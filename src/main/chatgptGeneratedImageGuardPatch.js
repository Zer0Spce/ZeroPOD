const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const sharp = require('sharp');
const { ChatGPTController } = require('./chatgptController');
const { automationError } = require('./automationUtils');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const CAPTURE_TIMEOUT_MS = 330000;
const DOM_STABLE_MS = 1600;
const UNLABELLED_STABLE_MS = 7000;
const NETWORK_QUIET_MS = 3000;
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
  // Independent rendered-media scan. ChatGPT can change or remove message
  // roles, and its artwork may be in a shadow root or a CSS image.
  const elements=[];
  function scan(root) {
    for (const node of root.querySelectorAll('*')) {
      elements.push(node);
      if(node.shadowRoot)scan(node.shadowRoot);
    }
  }
  scan(document);
  const composedParent=node=>node.parentElement||node.getRootNode()?.host||null;
  const ownerRole=node=>{
    for(let p=node;p;p=composedParent(p)){
      if(p.matches?.('form,[data-testid="composer"]'))return 'user';
      const role=p.getAttribute?.('data-message-author-role')||p.getAttribute?.('data-turn');
      if(role==='user'||role==='assistant')return role;
    }
    return '';
  };
  const editControls=elements.filter(el=>{
    if(!visible(el)||ownerRole(el)==='user')return false;
    const label=String(el.getAttribute('aria-label')||el.getAttribute('title')||
      (el.childElementCount===0?el.textContent:'')||'').trim();
    return /^(edit|edit image|download image|save image)$/i.test(label);
  }).filter(el=>!elements.some(other=>other!==el&&other.contains(el)&&
    /^(edit|edit image|download image|save image)$/i.test(String(other.getAttribute('aria-label')||other.getAttribute('title')||'').trim())));
  const lastUser=[...roots].filter(([,role])=>role==='user').at(-1)?.[0];
  const raw=[];
  const loaded=[];
  const sources=new Set([...document.images].map(img=>img.currentSrc||img.src||'').filter(Boolean));
  for (const el of elements) {
    let src='',width=0,height=0,ready=true,kind='';
    const tag=el.tagName?.toLowerCase();
    if(tag==='img'){
      src=el.currentSrc||el.src||'';width=el.naturalWidth||0;height=el.naturalHeight||0;
      ready=el.complete&&!/placeholder|loading|generating/i.test(el.alt||'');kind='img';
    }else if(tag==='image'&&el.namespaceURI==='http://www.w3.org/2000/svg'){
      src=el.href?.baseVal||el.getAttribute('href')||'';kind='svg-image';
    }else if(tag==='canvas'){
      width=el.width;height=el.height;kind='canvas';
    }else if(el.style?.backgroundImage&&el.style.backgroundImage!=='none'){
      const match=el.style.backgroundImage.match(/^url\(["']?(.*?)["']?\)$/);
      src=match?.[1]||'';kind='background';
    }else continue;
    if(src)sources.add(src);
    const rect=el.getBoundingClientRect();
    // Record the loaded image source even when a browser is offscreen or its
    // image wrapper has no recognized assistant or Edit markup.
    if(tag==='img'&&src&&ready&&width>=256&&height>=256){
      let anchor=el;
      while(anchor.getRootNode()?.host)anchor=anchor.getRootNode().host;
      const role=ownerRole(el);
      const style=getComputedStyle(el);
      loaded.push({src,width,height,ready:true,owner:role,order:loaded.length,
        afterUser:!lastUser||Boolean(lastUser.compareDocumentPosition(anchor)&4),
        visible:visible(el),displayWidth:rect.width,displayHeight:rect.height,
        hidden:style.display==='none'||style.visibility==='hidden',
        aliases:[el.src,el.currentSrc,...String(el.srcset||'').split(',').map(s=>s.trim().split(/\s+/)[0])].filter(Boolean),
        kind:'img',turnId:'loaded-artwork'});
    }
    if(!ready||!visible(el)||ownerRole(el)==='user')continue;
    if(rect.width<140||rect.height<140)continue;
    width=width||Math.round(rect.width);height=height||Math.round(rect.height);
    const distance=editControls.reduce((best,control)=>{
      const r=control.getBoundingClientRect();
      const horizontal=Math.max(0,rect.left-r.right,r.left-rect.right);
      const vertical=Math.abs((r.top+r.bottom)/2-rect.bottom);
      return Math.min(best,horizontal+vertical);
    },Infinity);
    // A final Edit/Download control close to the media is a stronger
    // completion signal than a guessed class name or an assistant count.
    const finalControl=distance<=160;
    if(kind==='canvas'){
      if(!finalControl||width<256||height<256)continue;
      try{src=el.toDataURL('image/png');}catch{continue;}
    }
    if(!src||!(/^(https?:|blob:|data:image\/)/i.test(src)))continue;
    sources.add(src);
    let documentAnchor=el;
    while(documentAnchor.getRootNode()?.host)documentAnchor=documentAnchor.getRootNode().host;
    const afterUser=!lastUser||Boolean(lastUser.compareDocumentPosition(documentAnchor)&4);
    raw.push({src,width,height,ready,kind,finalControl,distance,afterUser,
      owner:ownerRole(el),order:raw.length,turnId:'rendered-artwork'});
  }
  return {turns,cards,busy,raw,loaded,editCount:editControls.length,
    imageCount:elements.filter(el=>el.tagName?.toLowerCase()==='img').length,
    pageKind:location.pathname.startsWith('/c/')?'conversation':location.pathname==='/'?'home':'other',
    sources:[...sources]};
}

function createCaptureBaseline(state) {
  return {
    assistantCount: state.turns.filter(t=>t.role==='assistant').length,
    userCount: state.turns.filter(t=>t.role==='user').length,
    known: [...new Set(state.turns.map(t=>t.id).filter(Boolean))],
    sources: state.sources || [],
    cardCount: (state.cards||[]).length,
    cardIds: (state.cards||[]).map(c=>c.turnId).filter(Boolean),
    editCount:state.editCount||0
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
  if(newCard&&newCard.afterUser&&eligible(newCard)&&
      !(newCard.turnId&&(known.has(newCard.turnId)||submission.cardIds?.includes(newCard.turnId)))&&
      (!lastUser||newUser||fresh)&&(newUser||fresh||cards.length>(submission.cardCount||0))&&!latest?.busy)
    return [{...newCard,turnId:newCard.turnId||'new-final-card'}];

  // No role/card markup is required here. The newest loaded media must be
  // absent from the before-send baseline, follow the user message when it
  // exists, and have its own nearby finished-image control.
  if(latest?.busy||(!(state.editCount>(submission.editCount||0))&&!fresh&&!newUser))return [];
  const raw=(state.raw||[]).filter(img=>img.ready&&img.src&&!excluded.has(img.src)&&
    img.width>=256&&img.height>=256&&img.afterUser&&img.owner!=='user'&&img.finalControl);
  if(!raw.length)return [];
  return raw.sort((a,b)=>b.order-a.order||a.distance-b.distance).slice(0,3);
}

// Inspect the exact submitted browser page and any same-origin child frame.
// Avoid unrelated tabs, even if they also contain ChatGPT artwork.
async function inspectPage(page) {
  const state=await page.evaluate(readConversationArtwork);
  const frames=typeof page.frames==='function'?page.frames():[];
  for(const [index,frame] of frames.entries()){
    if(frame===page.mainFrame?.())continue;
    const url=frame.url();
    if(!/^https:\/\/chatgpt\.com(?:\/|$)/i.test(url)&&url!=='about:blank')continue;
    const child=await frame.evaluate(readConversationArtwork).catch(()=>null);
    if(!child)continue;
    state.sources.push(...child.sources);
    state.raw.push(...child.raw.map(img=>({...img,frameIndex:index,order:state.raw.length+img.order})));
    state.loaded.push(...child.loaded.map(img=>({...img,frameIndex:index,order:state.loaded.length+img.order})));
    state.editCount+=child.editCount;state.imageCount+=child.imageCount;
    state.busy=state.busy||child.busy;
  }
  return state;
}

const beforeSend=new WeakMap();
const previousSnapshot = ChatGPTController.prototype.snapshotAssistantState;
ChatGPTController.prototype.snapshotAssistantState = async function snapshotVerifiedArtwork(page) {
  const baseline = await previousSnapshot.call(this,page);
  const state = await inspectPage(page);
  return {...baseline, artworkSubmission:createCaptureBaseline(state)};
};
const previousSend=ChatGPTController.prototype.sendPrompt;
ChatGPTController.prototype.sendPrompt=async function sendWithArtworkBaseline(page,composer){
  beforeSend.delete(page);
  // Capture references/previews present in the composer BEFORE clicking Send,
  // so a reference re-rendered in the conversation cannot win.
  const state=await inspectPage(page);
  const result=await previousSend.call(this,page,composer);
  beforeSend.set(page,createCaptureBaseline(state));
  return result;
};

// Treat identical file IDs as the same asset even if a signed URL was renewed.
function sourceKey(src) {
  const value=String(src||'');
  if(!/^https?:/i.test(value))return value;
  try{
    const url=new URL(value);
    const id=(url.pathname+' '+(url.searchParams.get('id')||'')).match(/\b(?:file|asset)[_-][a-zA-Z0-9_-]{12,}/);
    return id?'asset:'+id[0].replace(/^file[-_]/,'file-'):value;
  }catch{return value;}
}

function freshLoadedImages(state, submission) {
  if(!submission||state.busy||state.turns.filter(t=>t.role==='assistant').at(-1)?.busy)return [];
  const excluded=new Set((submission.sources||[]).map(sourceKey));
  for(const turn of state.turns.filter(t=>t.role==='user'))for(const img of turn.images)excluded.add(sourceKey(img.src));
  const images=state.loaded||[];
  const eligible=img=>img.ready&&img.afterUser&&img.owner!=='user'&&!img.hidden&&
    img.width>=384&&img.height>=384&&!excluded.has(sourceKey(img.src))&&
    !(img.aliases||[]).some(src=>excluded.has(sourceKey(src)));
  return images.filter(eligible).sort((a,b)=>
    Number(b.visible)-Number(a.visible)||b.order-a.order||b.width*b.height-a.width*a.height);
}

async function captureCandidates(page, submission, baseline, referencePath) {
  const state = await inspectPage(page).catch(()=>null);
  if (!state) return {candidates:[],detail:'Browser page inspection failed'};
  let candidates=verifiedCandidates(state,submission);
  const assets=baseline?.networkObserver?.assets||[];
  // The live diagnostic reported 4 images, 4 network responses and 0 Edit
  // controls. Do not require a UI control or role marker to save a new image.
  // Bind network bytes to a newly loaded source and reject the reference
  // before selecting the candidate. Direct-source recovery also handles blob
  // URLs and URLs which were never observed by Playwright's network listener.
  const fresh=freshLoadedImages(state,submission);
  const started=baseline?.networkObserver?.generationStartedAt||0;
  const quiet=!assets.some(a=>a.at&&Date.now()-a.at<NETWORK_QUIET_MS);
  if(!candidates.length&&!state.busy&&quiet&&fresh.length){
    const matching=[];
    for(const image of fresh){
      const keys=new Set([image.src,...(image.aliases||[])].map(sourceKey));
      const asset=assets.filter(a=>keys.has(sourceKey(a.url))&&a.requestAt>=started&&started&&
        a.metadata?.width>=384&&a.metadata?.height>=384).sort((a,b)=>
          b.metadata.width*b.metadata.height-a.metadata.width*a.metadata.height||b.at-a.at)[0];
      if(asset){
        try{
          const check=await visuallyMatchesReference(asset.body,referencePath);
          if(check.match||!Number.isFinite(check.difference))continue;
          matching.push({...image,networkUrl:asset.url,unlabelled:true});
        }catch{}
      }else if(image.visible&&image.displayWidth>=140&&image.displayHeight>=140){
        matching.push({...image,unlabelled:true});
      }
    }
    // Prefer the last displayed image; other eligible sources remain retry
    // candidates if the first fails the byte/reference checks.
    candidates=matching;
  }

  // Existing narrow fallback when a new finished control exists but no
  // image source is readable. Never accept unrelated network traffic merely
  // because it is recent.
  if(!candidates.length&&!state.busy&&state.editCount>(submission?.editCount||0)){
    const excluded=new Set([...(submission?.sources||[]),...state.turns.filter(t=>t.role==='user').flatMap(t=>t.images.map(i=>i.src))]);
    const matches=[];
    const hashes=new Set();
    for(const asset of assets){
      if(!asset.requestAt||asset.requestAt<(baseline.networkObserver.generationStartedAt||Infinity)||
         excluded.has(asset.url)||asset.metadata?.width<512||asset.metadata?.height<512||!asset.metadata?.hasAlpha)continue;
      try{
        const stats=await sharp(asset.body,{failOn:'error'}).stats();
        if(stats.isOpaque)continue;
        const ref=await visuallyMatchesReference(asset.body,referencePath);
        if(ref.match||!Number.isFinite(ref.difference))continue;
        const hash=sha256(asset.body);if(hashes.has(hash))continue;hashes.add(hash);
        matches.push({src:asset.url,width:asset.metadata.width,height:asset.metadata.height,turnId:'finished-network-image',networkOnly:true});
      }catch{}
    }
    if(matches.length===1)candidates=matches;
  }
  return {candidates,detail:state.busy?'ChatGPT still generating':
    'Page '+state.pageKind+' · images '+state.imageCount+' · new large images '+fresh.length+
    ' · network '+assets.length+' · eligible '+candidates.length+
    (fresh.length?' · '+fresh.map(i=>i.width+'×'+i.height).slice(0,4).join(', '):'')};
}

async function saveCandidate(controller, page, projectId, baseline, candidate) {
  const dir = controller.projects.getProjectDir(projectId);
  // The displayed asset may live in a same-origin child frame.
  if(candidate.frameIndex!==undefined&&/^blob:/i.test(candidate.src)){
    const frame=page.frames()[candidate.frameIndex];
    const data=await frame.evaluate(async src=>{
      const response=await fetch(src);
      if(!response.ok)throw Error('Frame image fetch failed');
      const bytes=new Uint8Array(await response.arrayBuffer());
      let binary='';for(let i=0;i<bytes.length;i+=32768)binary+=String.fromCharCode(...bytes.subarray(i,i+32768));
      return btoa(binary);
    },candidate.src);
    return saveVerifiedBytes(controller,dir,Buffer.from(data,'base64'));
  }
  // Only network bytes matching the verified assistant image URL may be used.
  const asset = baseline.networkObserver?.assets?.find(a=>
    (a.url===candidate.src||a.url===candidate.networkUrl) &&
    (candidate.networkUrl||a.metadata?.width===candidate.width && a.metadata?.height===candidate.height || candidate.kind==='background'||candidate.kind==='svg-image'));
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
  if(typeof controller.fetchImageBytes==='function'){
    try{const {body}=await controller.fetchImageBytes(page,candidate.src);return await saveVerifiedBytes(controller,dir,body);}
    catch(error){errors.push('original image bytes: '+error.message);}
  }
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
  const submission = beforeSend.get(page)||baseline?.artworkSubmission;
  beforeSend.delete(page);
  step('Waiting for a new ChatGPT assistant response');
  const deadline = Date.now() + CAPTURE_TIMEOUT_MS;
  const stableDom = new Map();
  const rejected = new Set();
  let lastError = null;
  let lastProgress = 0;
  let warnedReference = false;

  while (Date.now() < deadline) {
    await this.assertNoHumanGate(page);
    const inspection=await captureCandidates(page,submission,baseline,referencePath);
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
        if (seen.count < 2 || now - seen.firstSeen < (candidate.unlabelled?UNLABELLED_STABLE_MS:DOM_STABLE_MS)) continue;

        let saved;
        try {
          step('Downloading verified ChatGPT artwork');
          saved = await saveCandidate(this, page, projectId, baseline, candidate);
          const savedBytes = fs.readFileSync(saved.savePath);
          await sharp(savedBytes,{failOn:'error'}).stats();
          const currentState=await inspectPage(page).catch(()=>null);
          const stillCurrent = candidate.unlabelled ?
            !!currentState&&freshLoadedImages(currentState,submission).some(image=>
              image.src===candidate.src&&image.width===candidate.width&&image.height===candidate.height) :
            (await captureCandidates(page, submission,baseline,referencePath)).candidates.some(image=>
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

  const finalInspection=await captureCandidates(page,submission,baseline,referencePath);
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
  verifiedCandidates,
  freshLoadedImages,
  sourceKey
};
