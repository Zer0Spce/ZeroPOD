const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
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
  // Some ChatGPT builds mount the finished image in a separate image card.
  // Identify it by its own Edit/Download control, never by global toolbar text.
  const cards = [];
  for (const img of document.images) {
    if (!img.complete || img.naturalWidth < 256 || img.naturalHeight < 256 || !visible(img)) continue;
    if (img.closest('form,[data-testid="composer"],[data-message-author-role="user"],[data-turn="user"]')) continue;
    let card = null;
    for (let node=img.parentElement, depth=0; node && depth<7; node=node.parentElement, depth++) {
      if (node.matches('main,body,html') || node.querySelectorAll('img').length!==1 ||
          node.querySelector('[data-message-author-role="user"],[data-turn="user"]')) break;
      const buttons = [...node.querySelectorAll('button,a[download]')];
      if (buttons.some(b=>/^(edit|edit image|download|download image|save image)$/i.test(
        String(b.getAttribute('aria-label')||b.getAttribute('title')||b.innerText||b.textContent||'').trim()) || b.hasAttribute('download'))) {
        card=node; break;
      }
    }
    if (!card) continue;
    const turn = [...roots].find(([root])=>root.contains(img));
    if (turn?.[1]==='user') continue;
    const host=img.closest('[data-testid^="conversation-turn-"],article,[data-turn]') || card;
    const hostId=host.getAttribute('data-message-id')||host.getAttribute('data-testid')||host.querySelector('[data-message-id]')?.getAttribute('data-message-id')||'';
    const lastUser=[...roots].filter(([,role])=>role==='user').at(-1)?.[0];
    const afterUser=!lastUser || Boolean(lastUser.compareDocumentPosition(img)&4);
    cards.push({src:img.currentSrc||img.src||'',width:img.naturalWidth,height:img.naturalHeight,
      ready:true,turnId:hostId,afterUser,owner:turn?.[1]||'',alt:img.alt||''});
  }
  return {turns, cards, busy, sources: [...document.images].map(img=>img.currentSrc||img.src||'').filter(Boolean)};
}

function createCaptureBaseline(state) {
  return {
    assistantCount: state.turns.filter(t=>t.role==='assistant').length,
    userCount: state.turns.filter(t=>t.role==='user').length,
    known: [...new Set(state.turns.map(t=>t.id).filter(Boolean))],
    sources: state.sources || [],
    cardCount: (state.cards||[]).length,
    cardIds: (state.cards||[]).map(c=>c.turnId).filter(Boolean)
  };
}

function verifiedCandidates(state, submission) {
  if (!submission || state.busy) return [];
  const assistants = state.turns.filter(t=>t.role==='assistant');
  const users = state.turns.filter(t=>t.role==='user');
  const latest = assistants.at(-1);
  const known = new Set(submission.known);
  const excluded = new Set(submission.sources);
  for (const turn of state.turns) if (turn !== latest || turn.role==='user')
    for (const image of turn.images) excluded.add(image.src);
  const fresh = latest && !latest.busy && (!users.length || users.at(-1).index < latest.index) &&
    (!latest.id || !known.has(latest.id)) &&
    (assistants.length > submission.assistantCount ||
      (latest.id && known.size && users.length && users.at(-1).id && !known.has(users.at(-1).id)));
  const eligible = img=>img.ready && img.src && img.width>=256 && img.height>=256 && !excluded.has(img.src);
  const primary = fresh ? latest.images.filter(eligible).map(img=>({...img,turnId:latest.id||'assistant-'+latest.index})) : [];
  if(primary.length) return primary.sort((a,b)=>b.width*b.height-a.width*a.height);

  // A completed image card is independent evidence when role markup changed.
  // Require a new card after the latest user turn, exclude known IDs and URLs,
  // and never accept a card belonging to an older known assistant turn.
  const cards=state.cards||[];
  const lastUser=users.at(-1);
  const newUser=users.length>submission.userCount || (lastUser?.id && !known.has(lastUser.id));
  const newCard=cards.at(-1);
  if (!newCard || !newCard.afterUser || !eligible(newCard) ||
      (newCard.turnId && (known.has(newCard.turnId)||submission.cardIds?.includes(newCard.turnId))) ||
      (lastUser && !newUser && !fresh) ||
      (!newUser && !fresh && cards.length<=(submission.cardCount||0))) return [];
  if (latest?.busy) return [];
  return [{...newCard,turnId:newCard.turnId||'new-final-card'}];
}

const previousSnapshot = ChatGPTController.prototype.snapshotAssistantState;
ChatGPTController.prototype.snapshotAssistantState = async function snapshotVerifiedArtwork(page) {
  const baseline = await previousSnapshot.call(this,page);
  const state = await page.evaluate(readConversationArtwork);
  return {...baseline, artworkSubmission:createCaptureBaseline(state)};
};

async function captureCandidates(page, submission) {
  const state = await page.evaluate(readConversationArtwork).catch(()=>null);
  if (!state) return {candidates:[],detail:'Browser page inspection failed'};
  const candidates=verifiedCandidates(state,submission);
  return {candidates,detail:state.busy?'ChatGPT still generating':
    'Assistant turns '+state.turns.filter(t=>t.role==='assistant').length+', finished cards '+(state.cards||[]).length+', eligible images '+candidates.length};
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
  const errors=[];
  // Read the browser's existing resource first; this avoids signed URL
  // re-fetch errors and works even when the original is no longer downloadable.
  if (/^https?:/i.test(candidate.src)) {
    let session;
    try {
      session=await page.context().newCDPSession(page);
      await session.send('Page.enable');
      const {frameTree}=await session.send('Page.getResourceTree');
      const find=(tree)=>tree.resources?.some(r=>r.url===candidate.src)?tree.frame.id:
        (tree.childFrames||[]).map(find).find(Boolean);
      const frameId=find(frameTree)||frameTree.frame.id;
      const resource=await session.send('Page.getResourceContent',{frameId,url:candidate.src});
      if(resource.base64Encoded) return await saveVerifiedBytes(controller,dir,Buffer.from(resource.content,'base64'));
    } catch(error){errors.push('browser cache: '+error.message);}
    finally {if(session) await session.detach().catch(()=>{});}
  }
  try {return await controller.saveGeneratedAsset(page,candidate.src,dir);}
  catch(error){errors.push('direct download: '+error.message);}
  // Use a native browser download only when a Download control is attached
  // to the exact verified image card. Never click the global Share toolbar.
  try {
    const index=await page.evaluate(src=>{
      const img=[...document.images].find(i=>(i.currentSrc||i.src)===src&&i.complete);
      if(!img)return -1;
      const all=[...document.querySelectorAll('button,a[download]')];
      for(let node=img.parentElement,depth=0;node&&depth<7;node=node.parentElement,depth++){
        if(node.matches('main,body,html')||node.querySelectorAll('img').length!==1||
           node.querySelector('[data-message-author-role="user"],[data-turn="user"]'))break;
        const button=[...node.querySelectorAll('button,a[download]')].find(b=>
          b.getClientRects().length&&(b.hasAttribute('download')||
          /^(download|download image|save image)$/i.test(String(b.getAttribute('aria-label')||b.getAttribute('title')||b.innerText||'').trim())));
        if(button)return all.indexOf(button);
      }
      return -1;
    },candidate.src);
    if(index>=0){
      const control=page.locator('button,a[download]').nth(index);
      const pending=page.waitForEvent('download',{timeout:10000}).catch(()=>null);
      await control.click({timeout:3000}).catch(()=>{});
      const download=await pending;
      if(download){
        const temp=path.join(dir,'capture-native-'+crypto.randomUUID()+'.tmp');
        try{await download.saveAs(temp);return await saveVerifiedBytes(controller,dir,fs.readFileSync(temp));}
        finally{fs.rmSync(temp,{force:true});}
      }
    }
  }catch(error){errors.push('native download: '+error.message);}
  // The already loaded image may be drawable even when the signed URL has
  // expired. Use native image pixels, not a screenshot or a background fill.
  try {
    const data=await page.evaluate(src=>{
      const img=[...document.images].find(i=>(i.currentSrc||i.src)===src&&i.complete&&i.naturalWidth);
      if(!img)throw Error('Rendered image is no longer present');
      const canvas=document.createElement('canvas');
      canvas.width=img.naturalWidth;canvas.height=img.naturalHeight;
      canvas.getContext('2d').drawImage(img,0,0);
      return canvas.toDataURL('image/png').split(',')[1];
    },candidate.src);
    return await saveVerifiedBytes(controller,dir,Buffer.from(data,'base64'));
  } catch(error){errors.push('rendered pixels: '+error.message);}
  throw Error(errors.map(s=>s.replace(/https?:\x2f\x2f[^\s)]+/g,'[image URL]')).join('; ').slice(0,600));
}

async function saveVerifiedBytes(controller,dir,body) {
  const metadata=await sharp(body,{failOn:'error'}).metadata();
  if(!['png','jpeg','webp'].includes(metadata.format)||metadata.width<256||metadata.height<256)
    throw Error('Unsupported or incomplete artwork');
  await sharp(body,{failOn:'error'}).stats();
  const ext=metadata.format==='jpeg'?'.jpg':'.'+metadata.format;
  const savePath=controller.nextDraftPath(dir,ext);
  fs.writeFileSync(savePath,body);
  return {savePath,metadata,mime:'image/'+metadata.format};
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
    const inspection=await captureCandidates(page,submission);
    const candidates=inspection.candidates.filter(candidate=>!rejected.has(candidate.src));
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

        let saved;
        try {
          step('Downloading verified ChatGPT artwork');
          saved = await saveCandidate(this, page, projectId, baseline, candidate);
          const savedBytes = fs.readFileSync(saved.savePath);
          await sharp(savedBytes,{failOn:'error'}).stats();
          const stillCurrent = (await captureCandidates(page, submission)).candidates.some(image=>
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
          if(saved?.savePath)fs.rmSync(saved.savePath,{force:true});
          lastError = error;
          if (error.code === 'REFERENCE_IMAGE_FALSE_POSITIVE') {
            rejected.add(candidate.src);
            warnedReference = true;
          }
        }
      }
    }

    if (Date.now() - lastProgress > 3000) {
      step(candidates.length ? (lastError?'Download retry: '+lastError.message.slice(0,180):'Verified artwork detected; preparing download') : inspection.detail+(warnedReference?' — reference rejected':''));
      lastProgress = Date.now();
    }
    await wait(320);
  }

  const finalInspection=await captureCandidates(page,submission);
  const error = new Error(
    `Image capture timed out. ${finalInspection.detail}. ${warnedReference?'Reference image rejected. ':''}${lastError ? lastError.message : 'No verified artwork bytes received.'}`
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
