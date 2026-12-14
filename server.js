const express = require('express');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3000;

// CORS हेडर ताकि localhost या किसी अन्य origin से fetch ब्लॉक न हो
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(200);
  }
  next();
});

app.use(express.json());

const publicDir = path.join(__dirname, 'public');
const rootIndexHtml = path.join(__dirname, 'index.html');
const publicIndexHtml = path.join(publicDir, 'index.html');

if (fs.existsSync(publicDir)) {
  app.use(express.static(publicDir));
}
app.use(express.static(__dirname));

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const IMAGE_API_KEY = process.env.IMAGE_API_KEY;

const CANDIDATE_MODELS = [
  process.env.GEMINI_MODEL,
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.0-flash',
  'gemini-1.5-flash'
].filter(Boolean);

async function generateWithAutoModelFallback(promptText) {
  let lastError = 'किसी भी Gemini मॉडल से जवाब नहीं मिल सका।';

  for (const modelName of CANDIDATE_MODELS) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: promptText }] }]
        })
      });

      const data = await response.json();

      if (response.ok) {
        const reply =
          data.candidates?.[0]?.content?.parts?.[0]?.text || 'कोई जवाब नहीं मिला।';
        return { reply, modelUsed: modelName };
      }

      const msg = data.error?.message || `HTTP ${response.status}`;
      lastError = `${modelName}: ${msg}`;

      const shouldTryNext =
        response.status === 404 ||
        /not found|not supported|deprecated|invalid model/i.test(msg);

      if (!shouldTryNext) {
        throw new Error(lastError);
      }
    } catch (err) {
      lastError = `${modelName}: ${err.message}`;
    }
  }

  throw new Error(lastError);
}

app.post('/api/chat', async (req, res) => {
  try {
    if (!GEMINI_API_KEY) {
      return res.status(400).json({ error: 'GEMINI_API_KEY सेट नहीं है।' });
    }

    const { prompt } = req.body;
    if (!prompt || !prompt.trim()) {
      return res.status(400).json({ error: 'कृपया कोई मैसेज लिखें।' });
    }

    const result = await generateWithAutoModelFallback(prompt.trim());
    res.json({
      reply: result.reply,
      modelUsed: result.modelUsed
    });
  } catch (err) {
    res.status(500).json({ error: err.message || 'सर्वर में त्रुटि आई।' });
  }
});

app.post('/api/image', async (req, res) => {
  try {
    const { prompt } = req.body;
    if (!prompt || !prompt.trim()) {
      return res.status(400).json({ error: 'कृपया इमेज का प्रॉम्प्ट लिखें।' });
    }

    const encodedPrompt = encodeURIComponent(prompt.trim());
    const imageUrl = `https://image.pollinations.ai/prompt/${encodedPrompt}?nologo=true${
      IMAGE_API_KEY ? `&key=${encodeURIComponent(IMAGE_API_KEY)}` : ''
    }`;

    res.json({ imageUrl });
  } catch (err) {
    res.status(500).json({ error: err.message || 'इमेज बनाने में त्रुटि आई।' });
  }
});

app.get('/', (req, res) => {
  if (fs.existsSync(publicIndexHtml)) {
    return res.sendFile(publicIndexHtml);
  }
  if (fs.existsSync(rootIndexHtml)) {
    return res.sendFile(rootIndexHtml);
  }
  res.status(404).send('index.html नहीं मिली। कृपया रिपॉजिटरी में index.html जोड़ें।');
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
