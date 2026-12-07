const fs = require('fs');
const crypto = require('crypto');
const sharp = require('sharp');
const { ChatGPTController } = require('./chatgptController');
const { automationError } = require('./automationUtils');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const CAPTURE_TIMEOUT_MS = 330000;
const DOM_STABLE_MS = 1600;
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

// Browser-side: support legacy author-role markup and conversation articles.
function readConversationArtwork() {
  const visible = (el) => {
    const rect = el.getBoundingClientRect(), style = getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.display !== 'none' &&
      style.visibility !== 'hidden' && Number(style.opacity || 1) !== 0;
  };
  const roleSelector = '[data-message-author-role="assistant"],[data-message-author-role="user"],[data-turn="assistant"],[data-turn="user"]';
  const roots = new Map();
  for (const marker of document.querySelectorAll(roleSelector)) {
    const role = marker.getAttribute('data-turn') || marker.getAttribute('data-message-author-role');
    const root = marker.closest('[data-turn="assistant"],[data-turn="user"],[data-testid^="conversation-turn-"],article') || marker;
    const ownRole = root.getAttribute('data-turn') || root.getAttribute('data-message-author-role');
    const explicitRoles = new Set([...root.querySelectorAll(roleSelector)].map(n=>n.getAttribute('data-turn')||n.getAttribute('data-message-author-role')));
    const scope = (ownRole && ownRole !== role) || (explicitRoles.has('user') && explicitRoles.has('assistant')) ? marker : root;
    if (!roots.has(scope)) roots.set(scope, role);
  }
  const busySelector = '[aria-busy="true"],[role="progressbar"],[data-state="loading"]';
  const turns = [...roots].map(([root, role], index) => {
    const id = root.getAttribute('data-message-id') ||
      root.querySelector('[data-message-id]')?.getAttribute('data-message-id') ||
      root.getAttribute('data-testid') || root.getAttribute('id') || '';
    const images = [...root.querySelectorAll('img')].filter(img => {
      const owner = img.closest(roleSelector);
      const ownerRole = owner?.getAttribute('data-turn') || owner?.getAttribute('data-message-author-role');
      return !(ownerRole && ownerRole !== role) && !img.closest('form,[data-testid="composer"]');
    }).map(img => ({
      src: img.currentSrc || img.src || '', width: img.naturalWidth || 0,
      height: img.naturalHeight || 0, ready: img.complete && visible(img) &&
        !/placeholder|loading|generating/i.test(img.alt || ''),
      alt: img.alt || ''
    }));
    return { role, id, index, images, busy: root.matches(busySelector) && visible(root) ||
      [...root.querySelectorAll(busySelector)].some(visible) };
  });
  const busy = [...document.querySelectorAll('button[data-testid="stop-button"],button[aria-label*="stop generating" i],button[aria-label*="stop streaming" i],button[aria-label="Stop response" i],button[aria-label*="cancel generation" i]')].some(visible);
  return {turns, busy, sources: [...document.images].map(img=>img.currentSrc||img.src||'').filter(Boolean)};
}

function createCaptureBaseline(state) {
  return {
    assistantCount: state.turns.filter(t=>t.role==='assistant').length,
    userCount: state.turns.filter(t=>t.role==='user').length,
    known: [...new Set(state.turns.map(t=>t.id).filter(Boolean))],
    sources: state.sources || []
  };
}

function verifiedCandidates(state, submission) {
  if (!submission || state.busy) return [];
  const assistants = state.turns.filter(t=>t.role==='assistant');
  const users = state.turns.filter(t=>t.role==='user');
  const latest = assistants.at(-1);
  if (!latest || latest.busy || (users.length && users.at(-1).index > latest.index)) return [];
  const known = new Set(submission.known);
  if (latest.id && known.has(latest.id)) return [];
  if (assistants.length <= submission.assistantCount &&
      !(latest.id && known.size && users.length && users.at(-1).id && !known.has(users.at(-1).id))) return [];
  const excluded = new Set(submission.sources);
  for (const turn of state.turns) if (turn !== latest)
    for (const image of turn.images) excluded.add(image.src);
  return latest.images.filter(img=>img.ready && img.src && img.width>=384 && img.height>=384 && !excluded.has(img.src))
    .map(img=>({...img, turnId:latest.id || 'assistant-'+latest.index}))
    .sort((a,b)=>b.width*b.height-a.width*a.height);
}

const previousSnapshot = ChatGPTController.prototype.snapshotAssistantState;
ChatGPTController.prototype.snapshotAssistantState = async function snapshotVerifiedArtwork(page) {
  const baseline = await previousSnapshot.call(this,page);
  const state = await page.evaluate(readConversationArtwork);
  return {...baseline, artworkSubmission:createCaptureBaseline(state)};
};

async function captureCandidates(page, submission) {
  const state = await page.evaluate(readConversationArtwork).catch(()=>null);
  return state ? verifiedCandidates(state, submission) : [];
}

async function saveCandidate(controller, page, projectId, baseline, candidate) {
  const dir = controller.projects.getProjectDir(projectId);
  // Only network bytes matching the verified assistant image URL may be used.
  const asset = baseline.networkObserver?.assets?.find(a=>a.url===candidate.src &&
    a.metadata?.width===candidate.width && a.metadata?.height===candidate.height);
  if (asset?.format?.ext && asset?.format?.mime) {
    const savePath = controller.nextDraftPath(dir,asset.format.ext);
    try {
      const metadata = await sharp(asset.body,{failOn:'error'}).metadata();
      await sharp(asset.body,{failOn:'error'}).stats();
      fs.writeFileSync(savePath,asset.body);
      return {savePath,metadata,mime:asset.format.mime};
    } catch { fs.rmSync(savePath,{force:true}); }
  }
  return controller.saveGeneratedAsset(page,candidate.src,dir);
}

ChatGPTController.prototype.captureGeneratedImage = async function captureGeneratedImageGuarded(page, projectId, baseline, step) {
  const project = this.projects.read(projectId);
  const referencePath = project.referencePath;
  const submission = baseline?.artworkSubmission;
  step('Waiting for a new ChatGPT assistant response');
  const deadline = Date.now() + CAPTURE_TIMEOUT_MS;
  const stableDom = new Map();
  const rejected = new Set();
  let lastError = null;
  let lastProgress = 0;
  let warnedReference = false;

  while (Date.now() < deadline) {
    await this.assertNoHumanGate(page);
    const candidates = (await captureCandidates(page, submission)).filter(candidate=>!rejected.has(candidate.src));
    {
      const keys = new Set(candidates.map((candidate) => `${candidate.turnId}|${candidate.src}|${candidate.width}x${candidate.height}`));
      for (const key of stableDom.keys()) if (!keys.has(key)) stableDom.delete(key);
      for (const candidate of candidates) {
        const now = Date.now();
        const key = `${candidate.turnId}|${candidate.src}|${candidate.width}x${candidate.height}`;
        const seen = stableDom.get(key) || { firstSeen: now, count: 0 };
        seen.count += 1;
        stableDom.set(key, seen);
        if (seen.count < 2 || now - seen.firstSeen < DOM_STABLE_MS) continue;

        try {
          step('Downloading verified ChatGPT artwork');
          const saved = await saveCandidate(this, page, projectId, baseline, candidate);
          const savedBytes = fs.readFileSync(saved.savePath);
          const stillCurrent = (await captureCandidates(page, submission)).some(image=>
            image.turnId===candidate.turnId && image.src===candidate.src && image.width===candidate.width && image.height===candidate.height);
          if (!stillCurrent) {
            fs.rmSync(saved.savePath, { force: true });
            stableDom.delete(key);
            continue;
          }
          const referenceCheck = await visuallyMatchesReference(savedBytes, referencePath);
          if (referenceCheck.match || !Number.isFinite(referenceCheck.difference)) {
            fs.rmSync(saved.savePath, { force: true });
            rejected.add(candidate.src);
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
            rejected.add(candidate.src);
            warnedReference = true;
          }
        }
      }
    }

    if (Date.now() - lastProgress > 3000) {
      step(candidates.length ? 'Waiting for final artwork to stabilize' : 'Waiting for new assistant artwork');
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
  readConversationArtwork,
  createCaptureBaseline,
  verifiedCandidates
};
