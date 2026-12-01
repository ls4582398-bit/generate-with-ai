'use strict';

const express = require('express');
const app = express();

const PORT = Number(process.env.PORT) || 3000;
const MODEL = '@cf/black-forest-labs/flux-1-schnell';
const BUILD_ID = 'image-only-cloudflare-flux-v1';

app.use(express.json({ limit: '2mb' }));
app.use(express.static(__dirname));

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    build: BUILD_ID,
    provider: 'Cloudflare Workers AI',
    model: MODEL,
    imageRoute: true,
    configured: Boolean(process.env.CF_ACCOUNT_ID && process.env.CF_API_TOKEN)
  });
});

// Small cooldown to prevent accidental repeated requests.
const lastRequest = new Map();
app.post('/api/generate-image', async (req, res) => {
  const key = req.ip || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  if (now - (lastRequest.get(key) || 0) < 15000) {
    return res.status(429).json({ error: 'Please wait 15 seconds before generating another image.' });
  }

  try {
    const prompt = String((req.body && req.body.prompt) || '').trim();
    if (!prompt) return res.status(400).json({ error: 'Please enter an image prompt.' });
    if (prompt.length > 1200) return res.status(400).json({ error: 'Prompt is too long. Keep it under 1,200 characters.' });

    const accountId = process.env.CF_ACCOUNT_ID;
    const apiToken = process.env.CF_API_TOKEN;
    if (!accountId || !apiToken) {
      return res.status(500).json({ error: 'Cloudflare settings are missing. Add CF_ACCOUNT_ID and CF_API_TOKEN in Render environment variables.' });
    }

    lastRequest.set(key, now);
    const endpoint = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${MODEL}`;
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ prompt, steps: 4 }),
      signal: AbortSignal.timeout(120000)
    });

    const contentType = response.headers.get('content-type') || '';
    if (!response.ok) {
      const detail = await response.text();
      console.error('Cloudflare image error:', detail.slice(0, 1500));
      return res.status(502).json({ error: 'Cloudflare image generation failed. Check model access, token permissions, and your Workers AI usage quota.' });
    }

    let imageBase64;
    if (contentType.includes('application/json')) {
      const result = await response.json();
      imageBase64 = result.result && (result.result.image || result.result.data);
      if (Array.isArray(imageBase64)) imageBase64 = imageBase64[0];
      if (imageBase64 && typeof imageBase64 === 'object') imageBase64 = imageBase64.b64_json || imageBase64.image;
    } else {
      imageBase64 = Buffer.from(await response.arrayBuffer()).toString('base64');
    }

    if (typeof imageBase64 !== 'string' || !imageBase64) {
      return res.status(502).json({ error: 'Cloudflare did not return image data. Check Render logs.' });
    }
    const image = imageBase64.startsWith('data:') ? imageBase64 : `data:image/png;base64,${imageBase64}`;
    return res.json({ image, dataURI: image });
  } catch (error) {
    console.error('Image generation error:', error && error.stack ? error.stack : error);
    const timedOut = error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    return res.status(timedOut ? 504 : 500).json({
      error: timedOut ? 'Image generation timed out. Try again later.' : (error.message || 'Image generation failed.')
    });
  }
});

app.listen(PORT, () => {
  console.log(`Image Creator ${BUILD_ID} listening on port ${PORT}`);
});
