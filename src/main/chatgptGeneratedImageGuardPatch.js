const fs = require('fs');
const crypto = require('crypto');
const sharp = require('sharp');
const { ChatGPTController } = require('./chatgptController');
const { automationError } = require('./automationUtils');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const CAPTURE_TIMEOUT_MS = 360000;
const DOM_STABLE_MS = 1200;
const REFERENCE_VISUAL_DIFF_MAX = 7.5;

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

async function normalizedPixels(input, background) {
  return sharp(input, { failOn: 'none' })
    .rotate()
    .resize(32, 32, { fit: 'fill', kernel: 'lanczos3' })
    .flatten({ background })
    .removeAlpha()
    .raw()
    .toBuffer();
}

async function normalizedImageDifference(leftInput, rightInput) {
  const differences = await Promise.all([255, 0].map(async (value) => {
    const background = { r: value, g: value, b: value };
    const [left, right] = await Promise.all([
      normalizedPixels(leftInput, background),
      normalizedPixels(rightInput, background)
    ]);
    if (!left.length || left.length !== right.length) return Number.POSITIVE_INFINITY;
    let total = 0;
    for (let index = 0; index < left.length; index += 1) total += Math.abs(left[index] - right[index]);
    return total / left.length;
  }));
  return Math.max(...differences);
}

async function visuallyMatchesReference(candidateBytes, referencePath) {
  if (!candidateBytes?.length || !referencePath || !fs.existsSync(referencePath)) {
    return { match: false, exact: false, difference: Number.POSITIVE_INFINITY };
  }

  const referenceBytes = fs.readFileSync(referencePath);
  if (referenceBytes.length === candidateBytes.length && sha256(referenceBytes) === sha256(candidateBytes)) {
    return { match: true, exact: true, difference: 0 };
  }

  try {
    const difference = await normalizedImageDifference(candidateBytes, referenceBytes);
    return {
      match: Number.isFinite(difference) && difference <= REFERENCE_VISUAL_DIFF_MAX,
      exact: false,
      difference
    };
  } catch {
    return { match: false, exact: false, difference: Number.POSITIVE_INFINITY };
  }
}

async function nonAssistantImageSources(page) {
  const sources = await page.evaluate(() => {
    const values = [];
    for (const img of document.querySelectorAll('img')) {
      const src = img.currentSrc || img.src || '';
      if (!src) continue;
      const assistant = img.closest('[data-message-author-role="assistant"]');
      if (!assistant) values.push(src);
    }
    return values;
  }).catch(() => []);
  return new Set(sources);
}

async function latestNewAssistantTurn(page, baseline) {
  const messages = page.locator('[data-message-author-role="assistant"]');
  const count = await messages.count();
  if (count <= Number(baseline?.count || 0)) return null;
  const newest = messages.nth(count - 1);
  const id = await newest.evaluate((node) => node.getAttribute('data-message-id') || node.closest('[data-message-id]')?.getAttribute('data-message-id') || null).catch(() => null);
  if (id && baseline?.ids?.has(id)) return null;
  return newest;
}

async function assistantTurnBusy(page, assistantMessage) {
  const globalStop = await page.locator([
    'button[data-testid="stop-button"]:visible',
    'button[aria-label*="stop generating" i]:visible',
    'button[title*="stop generating" i]:visible'
  ].join(',')).count().catch(() => 0);
  if (globalStop) return true;
  if (!assistantMessage) return true;

  return assistantMessage.evaluate((message) => {
    const turn = message.closest('[data-testid^="conversation-turn-"]') || message.closest('article') || message;
    const visible = (element) => {
      if (!(element instanceof Element)) return false;
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity || 1) !== 0;
    };

    const busyNode = [...turn.querySelectorAll('[aria-busy="true"], [role="progressbar"], [data-state="loading"], [data-testid*="progress" i], [data-testid*="loading" i]')]
      .some(visible);
    if (busyNode) return true;

    const controls = [...turn.querySelectorAll('button')]
      .filter(visible)
      .map((button) => `${button.innerText || ''} ${button.getAttribute('aria-label') || ''} ${button.getAttribute('title') || ''}`)
      .join(' ');
    return /stop generating|cancel generation/i.test(controls);
  }).catch(() => true);
}

// This function runs inside the browser; keep it self-contained for Playwright.
function collectAssistantImages(message, excluded) {
    const excludedSet = new Set(excluded || []);
    const visible = (element) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity || 1) !== 0;
    };

    const out = [];
    for (const img of message.querySelectorAll('img')) {
      if (img.closest('[data-message-author-role]') !== message) continue;
      if (!visible(img) || !img.complete) continue;
      const src = img.currentSrc || img.src || '';
      if (!src || excludedSet.has(src)) continue;
      const width = img.naturalWidth || 0;
      const height = img.naturalHeight || 0;
      if (width < 256 || height < 256) continue;
      const alt = img.alt || '';
      let score = Math.min((width * height) / 1000, 8000);
      if (/generated|create|imagegen|dall/i.test(`${alt} ${src}`)) score += 7000;
      if (/oaiusercontent\.com|imagegen|dall|generated|blob:/i.test(src)) score += 5000;
      if (width >= 768 && height >= 768) score += 3500;
      out.push({ src, width, height, score });
    }
    return out.sort((a, b) => b.score - a.score).slice(0, 8);
}

async function assistantImageCandidates(assistantMessage, excludedSources) {
  if (!assistantMessage) return [];
  return assistantMessage.evaluate(collectAssistantImages, [...excludedSources]).catch(() => []);
}

ChatGPTController.prototype.captureGeneratedImage = async function captureGeneratedImageGuarded(page, projectId, baseline, step) {
  const project = this.projects.read(projectId);
  const referencePath = project.referencePath;
  const excludedSources = new Set([
    ...[...(baseline?.imageSources || [])],
    ...[...(baseline?.allImageSources || [])]
  ]);

  // Capture the sent user/reference images separately. Only non-assistant images
  // are added here, so a very fast genuine assistant generation is never excluded.
  await wait(220);
  for (const source of await nonAssistantImageSources(page)) excludedSources.add(source);

  step('Waiting for a new ChatGPT assistant response');
  const deadline = Date.now() + CAPTURE_TIMEOUT_MS;
  const stableDom = new Map();
  let lastError = null;
  let lastProgress = 0;
  let warnedReference = false;

  while (Date.now() < deadline) {
    await this.assertNoHumanGate(page);
    const assistantMessage = await latestNewAssistantTurn(page, baseline);
    const busy = await assistantTurnBusy(page, assistantMessage);

    // Network traffic includes user uploads, old responses, and previews. Never
    // promote an arbitrary response to artwork; fetch only an image owned by
    // the new assistant message after generation is no longer busy.
    if (busy) stableDom.clear();
    if (!busy && assistantMessage) {
      const candidates = await assistantImageCandidates(assistantMessage, excludedSources);
      const keys = new Set(candidates.map((candidate) => `${candidate.src}|${candidate.width}x${candidate.height}`));
      for (const key of stableDom.keys()) if (!keys.has(key)) stableDom.delete(key);
      for (const candidate of candidates) {
        const now = Date.now();
        const key = `${candidate.src}|${candidate.width}x${candidate.height}`;
        const seen = stableDom.get(key) || { firstSeen: now, count: 0 };
        seen.count += 1;
        stableDom.set(key, seen);
        if (seen.count < 2 || now - seen.firstSeen < DOM_STABLE_MS) continue;

        try {
          const saved = await this.saveGeneratedAsset(page, candidate.src, this.projects.getProjectDir(projectId));
          const savedBytes = fs.readFileSync(saved.savePath);
          const current = await latestNewAssistantTurn(page, baseline);
          const stillCurrent = current && !(await assistantTurnBusy(page, current)) &&
            (await assistantImageCandidates(current, excludedSources)).some((image) =>
              image.src === candidate.src && image.width === candidate.width && image.height === candidate.height);
          if (!stillCurrent) {
            fs.rmSync(saved.savePath, { force: true });
            stableDom.delete(key);
            continue;
          }
          const referenceCheck = await visuallyMatchesReference(savedBytes, referencePath);
          if (referenceCheck.match || !Number.isFinite(referenceCheck.difference)) {
            fs.rmSync(saved.savePath, { force: true });
            excludedSources.add(candidate.src);
            warnedReference = true;
            step('Reference image ignored; waiting for generated artwork');
            continue;
          }

          this.projects.update(projectId, {
            status: 'awaiting-review',
            generatedImagePath: saved.savePath,
            generatedImage: {
              mime: saved.mime,
              width: saved.metadata.width,
              height: saved.metadata.height,
              hasAlpha: Boolean(saved.metadata.hasAlpha),
              source: candidate.src.startsWith('blob:') ? 'guarded-assistant-blob' : 'guarded-assistant-image'
            },
            automationStep: 'Ready for review',
            chatgptError: null
          });
          step('Generated image verified');
          step('Ready for review');
          return { ok: true, path: saved.savePath, method: 'guarded-assistant-image' };
        } catch (error) {
          lastError = error;
          if (error.code === 'REFERENCE_IMAGE_FALSE_POSITIVE') {
            excludedSources.add(candidate.src);
            warnedReference = true;
          }
        }
      }
    }

    if (Date.now() - lastProgress > 3000) {
      step(busy ? 'ChatGPT is still generating the image' : 'Waiting for final generated artwork');
      lastProgress = Date.now();
    }
    await wait(320);
  }

  const error = new Error(
    warnedReference
      ? 'ChatGPT did not expose a verified new generated image within 6 minutes. ZeroPOD rejected the uploaded reference image instead of using it as the result.'
      : `ChatGPT did not expose a verified generated image within 6 minutes${lastError ? `: ${lastError.message}` : '.'}`
  );
  this.projects.update(projectId, {
    status: 'chatgpt-recovery-needed',
    automationStep: 'Generated image capture needs attention',
    chatgptError: automationError(
      'chatgpt',
      'capture-generated-image',
      error,
      'Keep the completed ChatGPT generation open, then Retry. ZeroPOD now accepts only a new assistant-generated image and rejects the uploaded reference image.'
    )
  });
  throw error;
};

module.exports = {
  normalizedImageDifference,
  visuallyMatchesReference,
  REFERENCE_VISUAL_DIFF_MAX,
  collectAssistantImages
};
