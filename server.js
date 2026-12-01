'use strict';

const express = require('express');
const app = express();

const PORT = Number(process.env.PORT) || 3000;
const MODEL = '@cf/black-forest-labs/flux-2-klein-4b';
const BUILD_ID = 'image-creator-generate-and-edit-v2';

app.use(express.json({ limit: '12mb' }));
app.use(express.static(__dirname));

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    build: BUILD_ID,
    provider: 'Cloudflare Workers AI',
    model: MODEL,
    generateRoute: true,
    editRoute: true,
    configured: Boolean(process.env.CF_ACCOUNT_ID && process.env.CF_API_TOKEN)
  });
});

const lastRequest = new Map();

function decodeImageData(value) {
  if (typeof value !== 'string') throw new Error('Please select an image first.');
  const match = value.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\r\n]+)$/i);
  if (!match) throw new Error('Use a JPG, PNG, or WebP image.');
  const buffer = Buffer.from(match[2], 'base64');
  if (!buffer.length) throw new Error('The selected image is empty.');
  if (buffer.length > 5 * 1024 * 1024) throw new Error('Please choose an image smaller than 5 MB.');
  return { buffer, mime: match[1].toLowerCase() };
}

async function runModel({ prompt, imageData }) {
  const accountId = process.env.CF_ACCOUNT_ID;
  const apiToken = process.env.CF_API_TOKEN;
  if (!accountId || !apiToken) {
    const error = new Error('Cloudflare settings are missing. Add CF_ACCOUNT_ID and CF_API_TOKEN in Render environment variables.');
    error.status = 500;
    throw error;
  }

  const form = new FormData();
  form.append('prompt', prompt);
  form.append('width', '1024');
  form.append('height', '768');

  if (imageData) {
    const ext = imageData.mime === 'image/jpeg' ? 'jpg' : imageData.mime.split('/')[1];
    form.append('input_image_0', new Blob([imageData.buffer], { type: imageData.mime }), `source.${ext}`);
  }

  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${MODEL}`;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiToken}` },
    body: form,
    signal: AbortSignal.timeout(120000)
  });

  const contentType = response.headers.get('content-type') || '';
  if (!response.ok) {
    const detail = await response.text();
    console.error('Cloudflare image error:', detail.slice(0, 1800));
    const error = new Error('Cloudflare request failed. Check your Workers AI model access, token permissions, and daily Neurons quota.');
    error.status = 502;
    throw error;
  }

  let imageBase64;
  if (contentType.includes('application/json')) {
    const result = await response.json();
    if (result.success === false || result.errors?.length) {
      console.error('Cloudflare response:', JSON.stringify(result.errors).slice(0, 1200));
      const error = new Error('Cloudflare could not process this image. Try a simpler prompt or a smaller image.');
      error.status = 502;
      throw error;
    }
    imageBase64 = result.result && (result.result.image || result.result.data);
    if (Array.isArray(imageBase64)) imageBase64 = imageBase64[0];
    if (imageBase64 && typeof imageBase64 === 'object') imageBase64 = imageBase64.b64_json || imageBase64.image;
  } else {
    imageBase64 = Buffer.from(await response.arrayBuffer()).toString('base64');
  }

  if (typeof imageBase64 !== 'string' || !imageBase64) {
    const error = new Error('Cloudflare returned no image data. Check the Render logs.');
    error.status = 502;
    throw error;
  }
  return imageBase64.startsWith('data:') ? imageBase64 : `data:image/png;base64,${imageBase64}`;
}

async function handleImageRequest(req, res, isEdit) {
  const key = req.ip || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  if (now - (lastRequest.get(key) || 0) < 10000) {
    return res.status(429).json({ error: 'Please wait 10 seconds before trying again.' });
  }

  try {
    const prompt = String((req.body && req.body.prompt) || '').trim();
    if (!prompt) return res.status(400).json({ error: 'Please enter an instruction.' });
    if (prompt.length > 1200) return res.status(400).json({ error: 'Prompt is too long. Keep it under 1,200 characters.' });

    let imageData = null;
    if (isEdit) imageData = decodeImageData(req.body.image);

    lastRequest.set(key, now);
    const image = await runModel({ prompt, imageData });
    return res.json({ image, dataURI: image });
  } catch (error) {
    console.error('Image request error:', error && error.stack ? error.stack : error);
    return res.status(error.status || 500).json({ error: error.message || 'Image request failed.' });
  }
}

app.post('/api/generate-image', (req, res) => handleImageRequest(req, res, false));
app.post('/api/edit-image', (req, res) => handleImageRequest(req, res, true));

app.listen(PORT, () => {
  console.log(`Image Creator ${BUILD_ID} listening on port ${PORT}`);
});
