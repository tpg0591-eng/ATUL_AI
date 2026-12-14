const express = require('express');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const IMAGE_API_KEY = process.env.IMAGE_API_KEY;

// यदि मुख्य मॉडल का वर्ज़न/नाम बदल जाए या उपलब्ध न हो, तो यह लिस्ट खुद से अगले मॉडल को आज़माएगी
const CANDIDATE_MODELS = [
  process.env.GEMINI_MODEL,
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.0-flash',
  'gemini-1.5-flash'
].filter(Boolean);

// संभावित मॉडल लिस्ट से काम करने वाले मॉडल को अपने आप चुनने और आज़माने का फंक्शन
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

      // यदि मॉडल न मिले (404) या सपोर्ट न करे, तो बिना रुके अगले मॉडल पर जाएं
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

// 1. बातचीत (Chat) रूट — अपने आप सही मॉडल चुनकर जवाब लाएगा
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

// 2. इमेज बनाने (Image Generation) रूट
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

// मुख्य पेज
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
