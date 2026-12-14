const express = require('express');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3000;

// CORS हेडर ताकि किसी भी ब्राउज़र या वेबव्यू से आसानी से कनेक्ट हो सके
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

// Environment Variables से कीज़ सुरक्षित रूप से पढ़ना (नए-पुराने संभावित नामों के साथ)
function readEnvList(names) {
  const list = [];
  for (const name of names) {
    const val = process.env[name];
    if (typeof val === 'string' && val.trim()) {
      // यदि किसी ने कॉमा से दो कीज़ भी एक साथ डाल दी हों तो उन्हें भी अलग कर लें
      val
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .forEach((k) => {
          if (!list.includes(k)) list.push(k);
        });
    }
  }
  return list;
}

function getKeysConfig() {
  const geminiKeys = readEnvList([
    'GEMINI_API_KEY',
    'GEMINI_KEY',
    'GOOGLE_API_KEY',
    'GEMINI_API_KEY_1',
    'GEMINI_API_KEY_2',
    'GEMINI_BACKUP_KEY'
  ]);

  const openaiKeys = readEnvList([
    'OPENAI_API_KEY',
    'OPENAI_KEY',
    'OPENAI_BACKUP_KEY'
  ]);

  const replicateTokens = readEnvList([
    'REPLICATE_API_TOKEN',
    'REPLICATE_TOKEN',
    'REPLAVITY_API_TOKEN',
    'REPLAVITY_TOKEN'
  ]);

  const imageKeys = readEnvList([
    'IMAGE_API_KEY',
    'POLLINATIONS_API_KEY'
  ]);

  const preferredGeminiModel = (
    process.env.GEMINI_MODEL ||
    process.env.CHAT_MODEL ||
    ''
  )
    .replace(/^models\//, '')
    .trim();

  const preferredOpenAiModel = (
    process.env.OPENAI_MODEL || ''
  ).trim();

  const preferredReplicateModel = (
    process.env.REPLICATE_IMAGE_MODEL ||
    process.env.REPLICATE_MODEL ||
    'black-forest-labs/flux-schnell'
  ).trim();

  return {
    geminiKeys,
    openaiKeys,
    replicateTokens,
    imageKeys,
    preferredGeminiModel,
    preferredOpenAiModel,
    preferredReplicateModel
  };
}

// कैश ताकि हर सवाल पर बार-बार मॉडल सूची खोजने में समय बर्बाद न हो
let modelCache = {
  geminiModels: [],
  workingGeminiModel: '',
  workingOpenAiModel: '',
  workingReplicateModel: '',
  updatedAt: 0
};
const CACHE_TTL_MS = 1000 * 60 * 60; // 1 घंटा

// TTS, ऑडियो, लाइव, इमेज या एम्बेडिंग मॉडलों को टेक्स्ट चैट से बाहर रखने का फ़िल्टर
function isChatTextModel(modelName) {
  if (!modelName || typeof modelName !== 'string') return false;
  const clean = modelName.replace(/^models\//, '').toLowerCase();
  if (!clean.includes('gemini')) return false;
  if (/(tts|audio|live|embedding|imagen|veo|lyria|aqa)/i.test(clean)) {
    return false;
  }
  return true;
}

// टाइमआउट के साथ fetch ताकि कोई भी रिक्वेस्ट लंबे समय तक न अटके
async function fetchWithTimeout(url, options = {}, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// सर्वर और कीज़ की स्थिति जांचने का रूट
app.get('/api/health', (req, res) => {
  const cfg = getKeysConfig();
  res.json({
    ok: true,
    chatPair: {
      geminiKeysCount: cfg.geminiKeys.length,
      openaiKeysCount: cfg.openaiKeys.length,
      workingGeminiModel: modelCache.workingGeminiModel || null,
      workingOpenAiModel: modelCache.workingOpenAiModel || null
    },
    imagePair: {
      replicateTokensCount: cfg.replicateTokens.length,
      imageKeysCount: cfg.imageKeys.length,
      workingReplicateModel: modelCache.workingReplicateModel || null
    }
  });
});

// लाइव API से उपलब्ध Gemini चैट मॉडलों की सूची निकालना
async function discoverGeminiModels(geminiKeys, preferredModel) {
  const now = Date.now();
  const defaults = [
    preferredModel,
    modelCache.workingGeminiModel,
    'gemini-2.5-flash',
    'gemini-2.5-flash-lite',
    'gemini-2.0-flash',
    'gemini-2.0-flash-lite'
  ]
    .map((m) => (typeof m === 'string' ? m.replace(/^models\//, '').trim() : ''))
    .filter((m) => isChatTextModel(m));

  let liveModels = [];
  if (modelCache.geminiModels.length > 0 && now - modelCache.updatedAt < CACHE_TTL_MS) {
    liveModels = modelCache.geminiModels;
  } else {
    for (const apiKey of geminiKeys) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`;
        const res = await fetchWithTimeout(url, {}, 6000);
        if (!res.ok) continue;
        const data = await res.json();
        if (Array.isArray(data.models)) {
          liveModels = data.models
            .filter(
              (m) =>
                typeof m.name === 'string' &&
                isChatTextModel(m.name) &&
                (!Array.isArray(m.supportedGenerationMethods) ||
                  m.supportedGenerationMethods.includes('generateContent'))
            )
            .map((m) => m.name.replace(/^models\//, ''));
          if (liveModels.length > 0) {
            modelCache.geminiModels = liveModels;
            modelCache.updatedAt = now;
            break;
          }
        }
      } catch (_) {
        // अगली की या डिफ़ॉल्ट मॉडल पर चलें
      }
    }
  }

  return [...defaults, ...liveModels].filter(
    (item, idx, arr) => item && isChatTextModel(item) && arr.indexOf(item) === idx
  );
}

// पेयर 1A: Gemini से चैट जवाब लाना (मल्टी-की + मल्टी-मॉडल ऑटो-हील)
async function runGeminiPair(promptText, cfg) {
  if (!cfg.geminiKeys.length) {
    throw new Error('Gemini की उपलब्ध नहीं है।');
  }

  const models = await discoverGeminiModels(cfg.geminiKeys, cfg.preferredGeminiModel);
  let lastErr = 'Gemini से जवाब नहीं मिल सका।';

  for (const modelName of models.slice(0, 6)) {
    for (const apiKey of cfg.geminiKeys) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent?key=${encodeURIComponent(apiKey)}`;
        const res = await fetchWithTimeout(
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

        const data = await res.json().catch(() => ({}));
        if (res.ok) {
          const reply =
            data.candidates?.[0]?.content?.parts
              ?.map((p) => p.text)
              .filter(Boolean)
              .join('\n') || '';
          if (reply.trim()) {
            modelCache.workingGeminiModel = modelName;
            modelCache.updatedAt = Date.now();
            return { reply: reply.trim(), provider: `Gemini (${modelName})` };
          }
        }

        lastErr = data.error?.message || `HTTP ${res.status}`;
      } catch (err) {
        lastErr = err.name === 'AbortError' ? 'Gemini Timeout' : err.message;
      }
    }
  }

  throw new Error(lastErr);
}

// पेयर 1B: OpenAI से चैट जवाब लाना (बैकअप पेयर)
async function runOpenAiPair(promptText, cfg) {
  if (!cfg.openaiKeys.length) {
    throw new Error('OpenAI की उपलब्ध नहीं है।');
  }

  const models = [
    cfg.preferredOpenAiModel,
    modelCache.workingOpenAiModel,
    'gpt-4o-mini',
    'gpt-4.1-mini'
  ].filter((m, idx, arr) => m && arr.indexOf(m) === idx);

  let lastErr = 'OpenAI से जवाब नहीं मिल सका।';

  for (const model of models) {
    for (const apiKey of cfg.openaiKeys) {
      try {
        const res = await fetchWithTimeout(
          'https://api.openai.com/v1/chat/completions',
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${apiKey}`
            },
            body: JSON.stringify({
              model,
              messages: [
                {
                  role: 'system',
                  content: 'आप एक तेज़ और मददगार AI असिस्टेंट हैं। स्पष्ट और सरल भाषा में जवाब दें।'
                },
                { role: 'user', content: promptText }
              ]
            })
          },
          12000
        );

        const data = await res.json().catch(() => ({}));
        if (res.ok) {
          const reply = data.choices?.[0]?.message?.content?.trim() || '';
          if (reply) {
            modelCache.workingOpenAiModel = model;
            return { reply, provider: `OpenAI (${model})` };
          }
        }

        lastErr = data.error?.message || `HTTP ${res.status}`;
      } catch (err) {
        lastErr = err.name === 'AbortError' ? 'OpenAI Timeout' : err.message;
      }
    }
  }

  throw new Error(lastErr);
}

// पेयर 1 रूट: बातचीत और तेज़ वॉइस जवाब (Gemini -> OpenAI ऑटो-फ़ॉलबैक)
app.post('/api/chat', async (req, res) => {
  const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
  if (!prompt) {
    return res.status(400).json({ error: 'कृपया कोई सवाल या मैसेज लिखें।' });
  }

  const cfg = getKeysConfig();
  if (!cfg.geminiKeys.length && !cfg.openaiKeys.length) {
    return res.status(400).json({
      error: 'सर्वर में GEMINI_API_KEY या OPENAI_API_KEY सेट नहीं है।'
    });
  }

  const errors = [];

  if (cfg.geminiKeys.length) {
    try {
      const result = await runGeminiPair(prompt, cfg);
      return res.json({ reply: result.reply, modelUsed: result.provider });
    } catch (err) {
      errors.push(`Gemini: ${err.message}`);
    }
  }

  if (cfg.openaiKeys.length) {
    try {
      const result = await runOpenAiPair(prompt, cfg);
      return res.json({ reply: result.reply, modelUsed: result.provider });
    } catch (err) {
      errors.push(`OpenAI: ${err.message}`);
    }
  }

  return res.status(500).json({
    error: errors.join(' | ') || 'बातचीत में त्रुटि आई।'
  });
});

// पेयर 2A: Replicate से फ़ोटो/डिज़ाइन बनाना
async function runReplicateImagePair(prompt, cfg) {
  if (!cfg.replicateTokens.length) {
    throw new Error('Replicate टोकन सेट नहीं है।');
  }

  const modelsToTry = [
    cfg.preferredReplicateModel,
    modelCache.workingReplicateModel,
    'black-forest-labs/flux-schnell',
    'black-forest-labs/flux-dev'
  ].filter((m, idx, arr) => m && arr.indexOf(m) === idx);

  let lastErr = 'Replicate से फ़ोटो नहीं बन सकी।';

  for (const modelSlug of modelsToTry) {
    for (const token of cfg.replicateTokens) {
      try {
        const url = `https://api.replicate.com/v1/models/${modelSlug}/predictions`;
        const res = await fetchWithTimeout(
          url,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
              Prefer: 'wait=20'
            },
            body: JSON.stringify({
              input: {
                prompt,
                output_format: 'png'
              }
            })
          },
          25000
        );

        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          lastErr = data.detail || data.error || `Replicate HTTP ${res.status}`;
          continue;
        }

        let prediction = data;
        let attempts = 0;
        while (
          prediction &&
          prediction.status !== 'succeeded' &&
          prediction.status !== 'failed' &&
          prediction.status !== 'canceled' &&
          prediction.urls?.get &&
          attempts < 6
        ) {
          await new Promise((r) => setTimeout(r, 1500));
          const pollRes = await fetchWithTimeout(
            prediction.urls.get,
            { headers: { Authorization: `Bearer ${token}` } },
            10000
          );
          prediction = await pollRes.json().catch(() => prediction);
          attempts += 1;
        }

        if (prediction?.status === 'succeeded') {
          const out = prediction.output;
          const imageUrl = Array.isArray(out) ? out[0] : out;
          if (typeof imageUrl === 'string' && imageUrl.startsWith('http')) {
            modelCache.workingReplicateModel = modelSlug;
            return { imageUrl, provider: `Replicate (${modelSlug})` };
          }
        }

        lastErr = prediction?.error || 'Replicate से इमेज URL नहीं मिला।';
      } catch (err) {
        lastErr = err.name === 'AbortError' ? 'Replicate Timeout' : err.message;
      }
    }
  }

  throw new Error(lastErr);
}

// पेयर 2B: सुरक्षित इमेज फ़ॉलबैक
function buildFallbackImageUrl(prompt, cfg) {
  const encodedPrompt = encodeURIComponent(prompt);
  const seed = Math.floor(Math.random() * 1000000);
  const keyParam = cfg.imageKeys.length
    ? `&key=${encodeURIComponent(cfg.imageKeys[0])}`
    : '';
  return `https://image.pollinations.ai/prompt/${encodedPrompt}?nologo=true&seed=${seed}${keyParam}`;
}

// पेयर 2 रूट: फ़ोटो और डिज़ाइन बनाना (Replicate -> फ़ॉलबैक)
app.post('/api/image', async (req, res) => {
  const rawPrompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
  const prompt = rawPrompt || 'highly detailed creative design illustration';
  const cfg = getKeysConfig();

  if (cfg.replicateTokens.length) {
    try {
      const repResult = await runReplicateImagePair(prompt, cfg);
      return res.json({
        imageUrl: repResult.imageUrl,
        prompt,
        provider: repResult.provider
      });
    } catch (_) {
      // Replicate में कोटा/क्रेडिट की समस्या हो तो फ़ॉलबैक पर जाएं
    }
  }

  const fallbackUrl = buildFallbackImageUrl(prompt, cfg);
  return res.json({
    imageUrl: fallbackUrl,
    prompt,
    provider: 'Fallback'
  });
});

// फ़्रंटएंड index.html सर्व करना
app.get('/', (req, res) => {
  if (fs.existsSync(publicIndexHtml)) {
    return res.sendFile(publicIndexHtml);
  }
  if (fs.existsSync(rootIndexHtml)) {
    return res.sendFile(rootIndexHtml);
  }
  return res.status(404).send('index.html नहीं मिली।');
});

// सर्वर को क्रैश होने से बचाने वाला अंतिम सेफ्टी हैंडलर
app.use((err, req, res, next) => {
  console.error('Server error:', err);
  res.status(500).json({ error: 'सर्वर में त्रुटि आई।' });
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
// =========================================================================
// सबसे आखिर में जुड़ने वाला पहचान (Identity) व सुरक्षित चैट ओवरराइड कोड
// =========================================================================
(() => {
  if (typeof app === 'undefined' || typeof fetch === 'undefined') return;

  const APP_BRAND_NAME = (process.env.APP_NAME || 'Atul AI').trim();

  const IDENTITY_INSTRUCTION = [
    'आप एक AI असिस्टेंट हैं।',
    `यह ऐप "${APP_BRAND_NAME}" है।`,
    'इसे अतुल कुमार ने बनाया है, जो ढिलावली के रहने वाले हैं, जिनका ज़िला कासगंज है और वे उत्तर प्रदेश के निवासी हैं।',
    'जब भी कोई आपसे आपकी पहचान, ऐप के नाम या बनाने वाले के बारे में पूछे, तो ये तीनों बातें स्पष्ट और सरल रूप में बताएं।',
    'बाकी सभी सवालों का जवाब भी स्पष्ट, तेज़ और मददगार अंदाज़ में दें।'
  ].join(' ');

  function collectEnvKeys(names) {
    const keys = [];
    for (const name of names) {
      const val = process.env[name];
      if (typeof val === 'string' && val.trim()) {
        val
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
          .forEach((k) => {
            if (!keys.includes(k)) keys.push(k);
          });
      }
    }
    return keys;
  }

  function isTextChatModelName(name) {
    if (!name || typeof name !== 'string') return false;
    const clean = name.replace(/^models\//, '').toLowerCase();
    if (!clean.includes('gemini')) return false;
    if (/(tts|audio|live|embedding|imagen|veo|lyria|aqa)/i.test(clean)) return false;
    return true;
  }

  async function safeFetch(url, options = {}, timeoutMs = 12000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  async function askGeminiWithIdentity(prompt, geminiKeys) {
    const preferred = (process.env.GEMINI_MODEL || '').replace(/^models\//, '').trim();
    const candidateModels = [
      preferred,
      'gemini-2.5-flash',
      'gemini-2.5-flash-lite',
      'gemini-2.0-flash',
      'gemini-2.0-flash-lite'
    ].filter((m, idx, arr) => m && isTextChatModelName(m) && arr.indexOf(m) === idx);

    let lastError = 'Gemini से जवाब नहीं मिल सका।';

    for (const modelName of candidateModels) {
      for (const apiKey of geminiKeys) {
        try {
          const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent?key=${encodeURIComponent(apiKey)}`;
          const resp = await safeFetch(
            endpoint,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                systemInstruction: {
                  parts: [{ text: IDENTITY_INSTRUCTION }]
                },
                contents: [{ parts: [{ text: prompt }] }]
              })
            },
            12000
          );

          const json = await resp.json().catch(() => ({}));
          if (resp.ok) {
            const text =
              json.candidates?.[0]?.content?.parts
                ?.map((p) => p.text)
                .filter(Boolean)
                .join('\n') || '';
            if (text.trim()) {
              return { reply: text.trim(), modelUsed: `Gemini (${modelName})` };
            }
          }
          lastError = json.error?.message || `HTTP ${resp.status}`;
        } catch (err) {
          lastError = err && err.name === 'AbortError' ? 'Gemini Timeout' : (err && err.message) || 'Gemini त्रुटि';
        }
      }
    }

    throw new Error(lastError);
  }

  async function askOpenAiWithIdentity(prompt, openaiKeys) {
    const preferred = (process.env.OPENAI_MODEL || '').trim();
    const candidateModels = [preferred, 'gpt-4o-mini', 'gpt-4.1-mini'].filter(
      (m, idx, arr) => m && arr.indexOf(m) === idx
    );

    let lastError = 'OpenAI से जवाब नहीं मिल सका।';

    for (const model of candidateModels) {
      for (const apiKey of openaiKeys) {
        try {
          const resp = await safeFetch(
            'https://api.openai.com/v1/chat/completions',
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${apiKey}`
              },
              body: JSON.stringify({
                model,
                messages: [
                  { role: 'system', content: IDENTITY_INSTRUCTION },
                  { role: 'user', content: prompt }
                ]
              })
            },
            12000
          );

          const json = await resp.json().catch(() => ({}));
          if (resp.ok) {
            const text = json.choices?.[0]?.message?.content?.trim() || '';
            if (text) {
              return { reply: text, modelUsed: `OpenAI (${model})` };
            }
          }
          lastError = json.error?.message || `HTTP ${resp.status}`;
        } catch (err) {
          lastError = err && err.name === 'AbortError' ? 'OpenAI Timeout' : (err && err.message) || 'OpenAI त्रुटि';
        }
      }
    }

    throw new Error(lastError);
  }

  // Express राउटर स्टैक में सबसे ऊपर लगाकर पहले से मौजूद /api/chat से पहले चलाना
  app.post('/api/chat', async (req, res, next) => {
    try {
      const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
      if (!prompt) {
        return res.status(400).json({ error: 'कृपया कोई सवाल या मैसेज लिखें।' });
      }

      const geminiKeys = collectEnvKeys([
        'GEMINI_API_KEY',
        'GEMINI_KEY',
        'GOOGLE_API_KEY',
        'GEMINI_API_KEY_1',
        'GEMINI_API_KEY_2'
      ]);
      const openaiKeys = collectEnvKeys(['OPENAI_API_KEY', 'OPENAI_KEY', 'OPENAI_BACKUP_KEY']);

      if (!geminiKeys.length && !openaiKeys.length) {
        return res.status(400).json({
          error: 'सर्वर में GEMINI_API_KEY या OPENAI_API_KEY सेट नहीं है।'
        });
      }

      const errors = [];

      if (geminiKeys.length) {
        try {
          const gRes = await askGeminiWithIdentity(prompt, geminiKeys);
          return res.json({ reply: gRes.reply, modelUsed: gRes.modelUsed });
        } catch (err) {
          errors.push(`Gemini: ${err.message}`);
        }
      }

      if (openaiKeys.length) {
        try {
          const oRes = await askOpenAiWithIdentity(prompt, openaiKeys);
          return res.json({ reply: oRes.reply, modelUsed: oRes.modelUsed });
        } catch (err) {
          errors.push(`OpenAI: ${err.message}`);
        }
      }

      return res.status(500).json({
        error: errors.join(' | ') || 'बातचीत में त्रुटि आई।'
      });
    } catch (err) {
      return next(err);
    }
  });

  // Express के stack में इस नए '/api/chat' को सबसे पहले स्थान पर ले जाना ताकि पुराना '/api/chat' इसे न ढके
  if (app._router && Array.isArray(app._router.stack)) {
    const addedLayer = app._router.stack.pop();
    if (addedLayer) {
      app._router.stack.unshift(addedLayer);
    }
  }
})();
