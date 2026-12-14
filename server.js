const express = require('express');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3000;

// 1. CORS सेटिंग ताकि किसी भी लोकल या लाइव फ्रंटएंड से कॉल ब्लॉक न हो
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(200);
  }
  next();
});

app.use(express.json({ limit: '2mb' }));

// 2. स्टैटिक फ़ाइलें (public फ़ोल्डर या मुख्य फ़ोल्डर से)
const publicDir = path.join(__dirname, 'public');
const rootIndexHtml = path.join(__dirname, 'index.html');
const publicIndexHtml = path.join(publicDir, 'index.html');

if (fs.existsSync(publicDir)) {
  app.use(express.static(publicDir));
}
app.use(express.static(__dirname));

const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const IMAGE_API_KEY = (process.env.IMAGE_API_KEY || '').trim();

let cachedModels = null;
let cachedAt = 0;
const CACHE_TTL_MS = 1000 * 60 * 30; // 30 मिनट कैश

// सर्वर हेल्थ चेक रूट
app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    hasGeminiKey: Boolean(GEMINI_API_KEY),
    hasImageKey: Boolean(IMAGE_API_KEY)
  });
});

// आपकी API की पर उपलब्ध Gemini मॉडलों की सूची अपने आप लाना
async function getAvailableGeminiModels() {
  const now = Date.now();
  if (cachedModels && now - cachedAt < CACHE_TTL_MS) {
    return cachedModels;
  }

  const preferredOrder = [
    process.env.GEMINI_MODEL,
    'gemini-2.5-flash',
    'gemini-2.5-flash-lite',
    'gemini-2.0-flash',
    'gemini-2.0-flash-lite'
  ]
    .map((m) => (typeof m === 'string' ? m.trim() : ''))
    .filter(Boolean);

  if (!GEMINI_API_KEY) {
    return preferredOrder.length ? preferredOrder : ['gemini-2.5-flash'];
  }

  for (const apiVersion of ['v1beta', 'v1']) {
    try {
      const listUrl = `https://generativelanguage.googleapis.com/${apiVersion}/models?key=${encodeURIComponent(GEMINI_API_KEY)}`;
      const response = await fetch(listUrl);
      if (!response.ok) continue;

      const data = await response.json();
      if (!Array.isArray(data.models)) continue;

      const supported = data.models
        .filter(
          (m) =>
            typeof m.name === 'string' &&
            m.name.includes('gemini') &&
            (!Array.isArray(m.supportedGenerationMethods) ||
              m.supportedGenerationMethods.includes('generateContent'))
        )
        .map((m) => m.name.replace(/^models\//, ''));

      if (supported.length > 0) {
        const ordered = [];
        for (const p of preferredOrder) {
          if (supported.includes(p) && !ordered.includes(p)) {
            ordered.push(p);
          }
        }
        for (const s of supported) {
          if (!ordered.includes(s)) {
            ordered.push(s);
          }
        }
        cachedModels = ordered;
        cachedAt = now;
        return ordered;
      }
    } catch (_) {
      // अगले वर्ज़न या फ़ॉलबैक पर जाएं
    }
  }

  return preferredOrder.length ? preferredOrder : ['gemini-2.5-flash', 'gemini-2.0-flash'];
}

// उपलब्ध मॉडलों और API वर्ज़नों पर अपने आप फ़ॉलबैक करके जवाब लाना
async function generateWithAutoModelFallback(promptText) {
  const modelsToTry = await getAvailableGeminiModels();
  const versionsToTry = ['v1beta', 'v1'];
  let lastError = 'किसी भी Gemini मॉडल से जवाब नहीं मिल सका।';

  for (const modelName of modelsToTry) {
    for (const apiVersion of versionsToTry) {
      try {
        const url = `https://generativelanguage.googleapis.com/${apiVersion}/models/${encodeURIComponent(modelName)}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [
              {
                parts: [{ text: promptText }]
              }
            ]
          })
        });

        const data = await response.json().catch(() => ({}));

        if (response.ok) {
          const reply =
            data.candidates?.[0]?.content?.parts
              ?.map((p) => p.text)
              .filter(Boolean)
              .join('\n') || 'कोई जवाब नहीं मिला।';
          return { reply, modelUsed: `${modelName} (${apiVersion})` };
        }

        const msg = data.error?.message || `HTTP ${response.status}`;
        lastError = `${modelName} [${apiVersion}]: ${msg}`;

        // यदि API की ही अमान्य है तो तुरंत स्पष्ट संदेश दें
        if (/API key not valid|API_KEY_INVALID/i.test(msg)) {
          throw new Error('GEMINI_API_KEY सही नहीं है। कृपया Render में सही की जांचें।');
        }

        // मॉडल न मिले या कोटा/रेट लिमिट आए तो बिना रुके अगला मॉडल/वर्ज़न आज़माएं
        const shouldTryNext =
          response.status === 404 ||
          response.status === 429 ||
          response.status >= 500 ||
          /not found|not supported|deprecated|invalid model|quota|rate|resource_exhausted/i.test(msg);

        if (!shouldTryNext) {
          throw new Error(lastError);
        }
      } catch (err) {
        if (/GEMINI_API_KEY सही नहीं है/i.test(err.message)) {
          throw err;
        }
        lastError = `${modelName} [${apiVersion}]: ${err.message}`;
      }
    }
  }

  cachedModels = null;
  throw new Error(lastError);
}

// 3. बातचीत (Chat) रूट
app.post('/api/chat', async (req, res) => {
  try {
    if (!GEMINI_API_KEY) {
      return res.status(400).json({
        error: 'सर्वर में GEMINI_API_KEY सेट नहीं है। Environment Variables में की डालें।'
      });
    }

    const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
    if (!prompt) {
      return res.status(400).json({ error: 'कृपया कोई सवाल या मैसेज लिखें।' });
    }

    const result = await generateWithAutoModelFallback(prompt);
    return res.json({
      reply: result.reply,
      modelUsed: result.modelUsed
    });
  } catch (err) {
    return res.status(500).json({
      error: err.message || 'बातचीत के दौरान सर्वर में त्रुटि आई।'
    });
  }
});

// 4. फ़ोटो बनाने (Image Generation) रूट
app.post('/api/image', async (req, res) => {
  try {
    const rawPrompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
    const prompt = rawPrompt || 'beautiful artistic landscape';

    const encodedPrompt = encodeURIComponent(prompt);
    const seed = Math.floor(Math.random() * 1000000);
    const keyParam = IMAGE_API_KEY ? `&key=${encodeURIComponent(IMAGE_API_KEY)}` : '';
    const imageUrl = `https://image.pollinations.ai/prompt/${encodedPrompt}?nologo=true&seed=${seed}${keyParam}`;

    return res.json({
      imageUrl,
      prompt
    });
  } catch (err) {
    return res.status(500).json({
      error: err.message || 'फ़ोटो बनाने के दौरान त्रुटि आई।'
    });
  }
});

// 5. मुख्य पेज
app.get('/', (req, res) => {
  if (fs.existsSync(publicIndexHtml)) {
    return res.sendFile(publicIndexHtml);
  }
  if (fs.existsSync(rootIndexHtml)) {
    return res.sendFile(rootIndexHtml);
  }
  return res.status(404).send('index.html नहीं मिली। कृपया रिपॉजिटरी में index.html जोड़ें।');
});

// 6. अनहैंडल्ड एरर के लिए सेफ्टी नेट ताकि सर्वर क्रैश न हो
app.use((err, req, res, next) => {
  console.error('Unhandled server error:', err);
  res.status(500).json({ error: 'सर्वर में अप्रत्याशित त्रुटि आई।' });
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
