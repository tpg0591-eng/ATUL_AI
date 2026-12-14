const express = require('express');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3000;

// CORS हेडर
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
const CACHE_TTL_MS = 1000 * 60 * 60; // 1 घंटा कैश

// टाइमआउट के साथ fetch ताकि कोई रिक्वेस्ट कभी घंटों/मिनटों तक न अटके
async function fetchWithTimeout(url, options = {}, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    hasGeminiKey: Boolean(GEMINI_API_KEY),
    hasImageKey: Boolean(IMAGE_API_KEY),
    cachedModels
  });
});

async function fetchAvailableModelsFast() {
  const now = Date.now();
  if (cachedModels && now - cachedAt < CACHE_TTL_MS) {
    return cachedModels;
  }

  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(GEMINI_API_KEY)}`;
    const res = await fetchWithTimeout(url, {}, 6000);
    if (!res.ok) return [];
    const data = await res.json();
    if (!Array.isArray(data.models)) return [];

    const models = data.models
      .filter(
        (m) =>
          typeof m.name === 'string' &&
          m.name.includes('gemini') &&
          (!Array.isArray(m.supportedGenerationMethods) ||
            m.supportedGenerationMethods.includes('generateContent'))
      )
      .map((m) => m.name.replace(/^models\//, ''));

    if (models.length > 0) {
      cachedModels = models;
      cachedAt = now;
    }
    return models;
  } catch (_) {
    return [];
  }
}

async function callGeminiModel(modelName, promptText) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
  const response = await fetchWithTimeout(
    url,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: promptText }] }]
      })
    },
    12000
  );

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    const msg = data.error?.message || `HTTP ${response.status}`;
    const err = new Error(msg);
    err.status = response.status;
    throw err;
  }

  const reply =
    data.candidates?.[0]?.content?.parts
      ?.map((p) => p.text)
      .filter(Boolean)
      .join('\n') || 'कोई जवाब नहीं मिला।';

  return reply;
}

async function generateFastReply(promptText) {
  const primaryModels = [
    process.env.GEMINI_MODEL,
    ...(cachedModels || []),
    'gemini-2.5-flash',
    'gemini-2.5-flash-lite',
    'gemini-2.0-flash'
  ]
    .map((m) => (typeof m === 'string' ? m.trim() : ''))
    .filter((m, idx, arr) => m && arr.indexOf(m) === idx)
    .slice(0, 4); // ज़्यादा से ज़्यादा 4 तेज़ मॉडल

  let lastError = 'जवाब नहीं मिल सका।';

  for (const modelName of primaryModels) {
    try {
      const reply = await callGeminiModel(modelName, promptText);
      cachedModels = [modelName, ...(cachedModels || []).filter((x) => x !== modelName)];
      cachedAt = Date.now();
      return { reply, modelUsed: modelName };
    } catch (err) {
      lastError = err.name === 'AbortError' ? `${modelName}: समय सीमा समाप्त (Timeout)` : `${modelName}: ${err.message}`;
      if (/API key not valid|API_KEY_INVALID/i.test(err.message)) {
        throw new Error('GEMINI_API_KEY सही नहीं है।');
      }
    }
  }

  // यदि ऊपर के मॉडलों से नहीं चला तो एक बार लाइव सूची से पहला उपलब्ध मॉडल लेकर आज़माएं
  const discovered = await fetchAvailableModelsFast();
  for (const modelName of discovered.slice(0, 2)) {
    if (primaryModels.includes(modelName)) continue;
    try {
      const reply = await callGeminiModel(modelName, promptText);
      return { reply, modelUsed: modelName };
    } catch (err) {
      lastError = err.name === 'AbortError' ? `${modelName}: समय सीमा समाप्त (Timeout)` : `${modelName}: ${err.message}`;
    }
  }

  throw new Error(lastError);
}

app.post('/api/chat', async (req, res) => {
  try {
    if (!GEMINI_API_KEY) {
      return res.status(400).json({ error: 'सर्वर में GEMINI_API_KEY सेट नहीं है।' });
    }

    const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
    if (!prompt) {
      return res.status(400).json({ error: 'कृपया कोई सवाल या मैसेज लिखें।' });
    }

    const result = await generateFastReply(prompt);
    return res.json({
      reply: result.reply,
      modelUsed: result.modelUsed
    });
  } catch (err) {
    return res.status(500).json({
      error: err.message || 'बातचीत में त्रुटि आई।'
    });
  }
});

app.post('/api/image', async (req, res) => {
  try {
    const rawPrompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
    const prompt = rawPrompt || 'beautiful artistic landscape';

    const encodedPrompt = encodeURIComponent(prompt);
    const seed = Math.floor(Math.random() * 1000000);
    const keyParam = IMAGE_API_KEY ? `&key=${encodeURIComponent(IMAGE_API_KEY)}` : '';
    const imageUrl = `https://image.pollinations.ai/prompt/${encodedPrompt}?nologo=true&seed=${seed}${keyParam}`;

    return res.json({ imageUrl, prompt });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'फ़ोटो बनाने में त्रुटि आई।' });
  }
});

app.get('/', (req, res) => {
  if (fs.existsSync(publicIndexHtml)) {
    return res.sendFile(publicIndexHtml);
  }
  if (fs.existsSync(rootIndexHtml)) {
    return res.sendFile(rootIndexHtml);
  }
  return res.status(404).send('index.html नहीं मिली।');
});

app.use((err, req, res, next) => {
  console.error('Server error:', err);
  res.status(500).json({ error: 'सर्वर में त्रुटि आई।' });
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
