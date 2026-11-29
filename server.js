const express = require('express');

const app = express();
app.use(express.json({ limit: '18mb' }));
app.use(express.static(__dirname));

const PORT = process.env.PORT || 3000;
const VIDEO_MODEL = 'lightricks/ltx-2-3-fast';

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    provider: 'Cloudflare Workers AI',
    videoModel: VIDEO_MODEL,
    videoEnabled: process.env.ENABLE_VIDEO_GENERATION === 'true'
  });
});

function decodeImageDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string') throw new Error('Selected photo data is missing.');
  const match = dataUrl.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=]+)$/i);
  if (!match) throw new Error('Photo must be JPG, PNG, or WEBP. Please choose another photo.');
  const buffer = Buffer.from(match[2], 'base64');
  if (!buffer.length || buffer.length > 10 * 1024 * 1024) {
    throw new Error('Photo is empty or larger than 10 MB. Choose a smaller photo.');
  }
  const subtype = match[1].toLowerCase().replace('image/', '');
  const extension = subtype === 'jpeg' ? 'jpg' : subtype;
  const mimeType = subtype === 'jpg' ? 'image/jpeg' : `image/${subtype}`;
  return { buffer, extension, mimeType };
}

async function uploadPhotoToCloudflare(dataUrl, accountId, token) {
  const { buffer, extension, mimeType } = decodeImageDataUrl(dataUrl);
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mimeType }), `video-input.${extension}`);

  const uploadResponse = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/images/v1`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
      signal: AbortSignal.timeout(60000)
    }
  );

  const uploadResult = await uploadResponse.json().catch(() => ({}));
  if (!uploadResponse.ok || !uploadResult.success) {
    console.error('Cloudflare Images upload failed:', JSON.stringify(uploadResult.errors || uploadResult));
    throw new Error('Cloudflare photo upload failed. Check that your API token has Cloudflare Images:Edit permission and Images is enabled.');
  }

  const variants = uploadResult.result && uploadResult.result.variants;
  const publicImageUrl = Array.isArray(variants) ? variants.find(Boolean) : null;
  if (!publicImageUrl || !/^https:\/\//i.test(publicImageUrl)) {
    throw new Error('Cloudflare did not return a public HTTPS photo URL. Check Cloudflare Images settings.');
  }
  return publicImageUrl;
}

app.post('/api/generate-video', async (req, res) => {
  try {
    if (process.env.ENABLE_VIDEO_GENERATION !== 'true') {
      return res.status(403).json({
        error: 'Video generation is disabled until an adult account owner reviews and enables possible paid usage.'
      });
    }

    const prompt = String((req.body && req.body.prompt) || '').trim();
    const imageData = req.body && req.body.image;
    if (!prompt) return res.status(400).json({ error: 'Please enter a video prompt.' });
    if (prompt.length > 1200) return res.status(400).json({ error: 'Prompt is too long. Keep it under 1,200 characters.' });

    const accountId = process.env.CF_ACCOUNT_ID;
    const aiToken = process.env.CF_API_TOKEN;
    const imagesToken = process.env.CF_IMAGES_API_TOKEN || aiToken;
    if (!accountId || !aiToken) {
      return res.status(500).json({ error: 'Cloudflare account settings are missing. Add CF_ACCOUNT_ID and CF_API_TOKEN in Render environment variables.' });
    }

    const input = {
      prompt,
      duration: 6,
      resolution: '1280x720',
      fps: 24,
      generate_audio: false
    };

    if (imageData) {
      if (!imagesToken) return res.status(500).json({ error: 'Add a Cloudflare Images API token to use a gallery photo.' });
      input.image_uri = await uploadPhotoToCloudflare(imageData, accountId, imagesToken);
    }

    const endpoint = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${VIDEO_MODEL}`;
    const aiResponse = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${aiToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(300000)
    });

    const contentType = aiResponse.headers.get('content-type') || '';
    let result;
    if (contentType.includes('application/json')) {
      result = await aiResponse.json();
    } else {
      const text = await aiResponse.text();
      console.error('Unexpected Cloudflare response:', text.slice(0, 1000));
      return res.status(502).json({ error: 'Cloudflare returned an unexpected response. Check the Render logs.' });
    }

    if (!aiResponse.ok || result.success === false) {
      console.error('Cloudflare Workers AI error:', JSON.stringify(result.errors || result));
      return res.status(502).json({ error: 'Cloudflare video generation failed. Check model access, token permissions, and billing in Cloudflare.' });
    }

    const videoUrl = result.result && (result.result.video || result.result.url);
    if (!videoUrl || !/^https:\/\//i.test(videoUrl)) {
      console.error('Cloudflare video result had no HTTPS video URL:', JSON.stringify(result).slice(0, 1500));
      return res.status(502).json({ error: 'Cloudflare did not return a video URL. Check the Render logs.' });
    }

    return res.json({ videoUrl, duration: 6, resolution: '720p' });
  } catch (error) {
    console.error('Video generation error:', error.message);
    const isTimeout = error.name === 'TimeoutError' || error.name === 'AbortError';
    return res.status(isTimeout ? 504 : 500).json({
      error: isTimeout ? 'Video generation timed out. Try again later.' : error.message || 'Something went wrong while generating the video.'
    });
  }
});

app.listen(PORT, () => {
  console.log(`Video Creator backend listening on port ${PORT}`);
});
