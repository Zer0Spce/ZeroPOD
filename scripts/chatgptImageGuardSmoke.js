const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');
const { ChatGPTController } = require('../src/main/chatgptController');
const {
  visuallyMatchesReference,
  normalizedImageDifference,
  readConversationArtwork,
  createCaptureBaseline,
  verifiedCandidates,
  freshLoadedImages
} = require('../src/main/chatgptGeneratedImageGuardPatch');

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zeropod-chatgpt-imageguard-'));
  const referencePath = path.join(root, 'reference.png');

  try {
    const reference = await sharp({
      create: {
        width: 800,
        height: 1000,
        channels: 4,
        background: { r: 20, g: 24, b: 28, alpha: 1 }
      }
    })
      .composite([
        {
          input: Buffer.from('<svg width="500" height="180" xmlns="http://www.w3.org/2000/svg"><rect width="500" height="180" fill="#111827"/><text x="250" y="115" text-anchor="middle" font-size="86" font-family="Arial" fill="#ffffff">REFERENCE</text></svg>'),
          left: 150,
          top: 380
        }
      ])
      .png()
      .toBuffer();

    fs.writeFileSync(referencePath, reference);

    // Same visual image, resized and JPEG-compressed: this mimics ChatGPT/Akamai
    // returning a thumbnail/transcoded copy of the uploaded reference.
    const transcodedReference = await sharp(reference)
      .resize(400, 500)
      .jpeg({ quality: 82 })
      .toBuffer();

    const same = await visuallyMatchesReference(transcodedReference, referencePath);
    assert(same.match, `transcoded reference should be rejected (difference ${same.difference})`);

    // A clearly different generated design must remain eligible.
    const generated = await sharp({
      create: {
        width: 800,
        height: 1000,
        channels: 4,
        background: { r: 255, g: 255, b: 255, alpha: 0 }
      }
    })
      .composite([
        {
          input: Buffer.from('<svg width="700" height="500" xmlns="http://www.w3.org/2000/svg"><rect width="700" height="500" fill="none"/><text x="350" y="250" text-anchor="middle" font-size="110" font-family="Arial" fill="#ff7a00">NEW DESIGN</text><circle cx="350" cy="350" r="70" fill="#22c55e"/></svg>'),
          left: 50,
          top: 250
        }
      ])
      .png()
      .toBuffer();

    const different = await visuallyMatchesReference(generated, referencePath);
    assert(!different.match, `different generated image should not be rejected (difference ${different.difference})`);

    const diff = await normalizedImageDifference(reference, generated);
    assert(Number.isFinite(diff) && diff > 7.5, `expected a meaningful visual difference, got ${diff}`);

    // Transparent white art must not disappear against a white comparison background.
    const blankPath = path.join(root, 'blank.png');
    const blank = await sharp({create:{width:800,height:1000,channels:4,background:{r:255,g:255,b:255,alpha:0}}}).png().toBuffer();
    fs.writeFileSync(blankPath, blank);
    const whiteArt = await sharp(blank).composite([{input:Buffer.from('<svg width="800" height="1000" xmlns="http://www.w3.org/2000/svg"><rect x="100" y="200" width="600" height="600" fill="white"/></svg>')}]).png().toBuffer();
    assert(!(await visuallyMatchesReference(whiteArt, blankPath)).match, 'white transparent artwork must differ from a blank reference');

    // The production bootstrap must actually activate the tested guard before
    // the policy wrapper captures the controller method.
    const bootstrap = fs.readFileSync(path.join(__dirname, '../src/main/bootstrap.js'), 'utf8');
    const guardIndex = bootstrap.indexOf("require('./chatgptGeneratedImageGuardPatch')");
    assert(guardIndex > bootstrap.indexOf("require('./chatgptLiveReliabilityPatch')") &&
      guardIndex < bootstrap.indexOf("require('./chatgptPolicyRejectionPatch')"),
      'guard must be loaded after live capture and before policy wrapper');

    // Exercise actual browser selectors with the newer data-turn markup:
    // the rendered artwork is a sibling of the inner assistant role node.
    const { JSDOM } = require('jsdom');
    const dom = new JSDOM('<main><article data-turn="assistant" data-testid="conversation-turn-1"><img src="https://example.test/old.png"></article></main>',{url:'https://chatgpt.com/c/test'});
    const win = dom.window;
    const main = win.document.querySelector('main');
    function readyImages() {
      for (const img of win.document.images) {
        Object.defineProperties(img, {
          complete: {configurable:true,value:!img.src.includes('partial')},
          naturalWidth: {configurable:true,value:800},
          naturalHeight: {configurable:true,value:1000}
        });
      }
      for (const el of win.document.querySelectorAll('*')) {
        el.getBoundingClientRect = () => ({width:300,height:400});
      }
    }
    const previousDocument = global.document, previousStyle = global.getComputedStyle, previousLocation=global.location;
    global.document = win.document;
    global.location=win.location;
    global.getComputedStyle = win.getComputedStyle.bind(win);
    try {
      readyImages();
      const submission = createCaptureBaseline(readConversationArtwork());
      main.insertAdjacentHTML('beforeend', '<article data-turn="user" data-testid="conversation-turn-2"><img src="https://example.test/reference.png"></article><article data-turn="assistant" data-testid="conversation-turn-3"><div data-message-author-role="assistant" data-message-id="new-turn">Worked for 1m 19s</div><img src="https://example.test/generated.png"><img src="https://example.test/partial.png"><button>Edit</button></article>');
      readyImages();
      const candidates = verifiedCandidates(readConversationArtwork(), submission);
      assert(candidates.length === 1 && candidates[0].src.endsWith('/generated.png'),
        'only loaded artwork in the new assistant article is eligible');
      const stop = win.document.createElement('button');
      stop.setAttribute('data-testid','stop-button');
      main.append(stop);
      readyImages();
      assert(!verifiedCandidates(readConversationArtwork(),submission).length,'no capture during generation');
      stop.remove();
      const updates = [], fetched = [];
      const savedPath = path.join(root, 'captured.png');
      const page = { evaluate: async fn => fn() };
      const controller = {
        projects: {
          read: () => ({referencePath}),
          getProjectDir: () => root,
          update: (_id, patch) => updates.push(patch)
        },
        assertNoHumanGate: async () => {},
        saveGeneratedAsset: async (_page, src) => {
          fetched.push(src);
          fs.writeFileSync(savedPath, generated);
          return {savePath:savedPath,mime:'image/png',metadata:await sharp(generated).metadata()};
        }
      };
      const captured = await ChatGPTController.prototype.captureGeneratedImage.call(
        controller,page,'test',{
          artworkSubmission:submission,
          networkObserver:{assets:[{url:'https://example.test/reference.png',body:reference}]}
        },()=>{}
      );
      assert(captured.path===savedPath && fetched.length===1 && fetched[0].endsWith('/generated.png'),
        'uploaded reference traffic must not win');
      assert(updates.some(p=>p.status==='awaiting-review'&&p.generatedImagePath===savedPath),
        'verified artwork should reach review');
      assert(fs.readFileSync(savedPath).equals(generated),'saved bytes must be generated artwork');
      // Current UI may expose only the completed image card and its Edit
      // action, without an assistant role marker around the artwork.
      const oldAssistant=main.querySelector('[data-testid="conversation-turn-3"]');
      oldAssistant.remove();
      main.insertAdjacentHTML('beforeend','<article data-testid="conversation-turn-4"><div><img src="https://example.test/card.png"><button>Edit</button></div></article>');
      readyImages();
      const cardCandidates=verifiedCandidates(readConversationArtwork(),submission);
      assert(cardCandidates.length===1&&cardCandidates[0].src.endsWith('/card.png'),'new completed card is eligible without an assistant role');
      const user=main.querySelector('[data-turn="user"]');
      user.innerHTML='<div><img src="https://example.test/reference.png"><button>Edit</button></div>';
      readyImages();
      assert(verifiedCandidates(readConversationArtwork(),submission).every(x=>!x.src.endsWith('/reference.png')),'user card must be excluded');
      // Mock Chrome DevTools returning cached image bytes, not a fresh HTTP request.
      controller.nextDraftPath=()=>path.join(root,'cached.png');
      page.context=()=>({newCDPSession:async()=>({
        send:async method=>method==='Page.getResourceTree'?{frameTree:{frame:{id:'main'},resources:[{url:'https://example.test/card.png'}]}}:
          method==='Page.getResourceContent'?{base64Encoded:true,content:generated.toString('base64')}:{},
        detach:async()=>{}
      })});
      controller.saveGeneratedAsset=async()=>{throw Error('direct fetch unavailable');};
      const cached=await ChatGPTController.prototype.captureGeneratedImage.call(controller,page,'test',{artworkSubmission:submission},()=>{});
      assert(fs.readFileSync(cached.path).equals(generated),'browser cache must recover the actual finished artwork');
      delete page.context;
      main.querySelector('[data-testid="conversation-turn-4"]').remove();
      main.append(oldAssistant);
      readyImages();
      // Reproduce the user's exact reported condition: zero recognized
      // assistant turns and zero old-style cards, but a finished raw image.
      const priorMarkup=main.innerHTML;
      main.innerHTML='<div><img src="https://example.test/old.png"></div><div><img src="https://example.test/reference.png"></div>';
      readyImages();
      const rawBaseline=createCaptureBaseline(readConversationArtwork());
      main.insertAdjacentHTML('beforeend','<section><img src="https://example.test/raw.png"><img src="https://example.test/partial.png"><span role="button">Edit</span></section>');
      readyImages();
      for(const el of win.document.querySelectorAll('*'))el.getBoundingClientRect=()=>el.matches('[role="button"]')?({left:10,right:60,top:370,bottom:400,width:50,height:30}):({left:0,right:300,top:0,bottom:400,width:300,height:400});
      const rawState=readConversationArtwork();
      assert(rawState.turns.length===0&&rawState.cards.length===0,'fixture must have zero assistant turns and legacy cards');
      assert(verifiedCandidates(rawState,rawBaseline)[0]?.src.endsWith('/raw.png'),'finished artwork is discoverable without assistant/card selectors');
      controller.saveGeneratedAsset=async(_page,src)=>{
        assert(src.endsWith('/raw.png'),'must download the new raw artwork only');
        const file=path.join(root,'raw.png');fs.writeFileSync(file,generated);
        return {savePath:file,metadata:await sharp(generated).metadata(),mime:'image/png'};
      };
      const rawCapture=await ChatGPTController.prototype.captureGeneratedImage.call(controller,page,'test',{artworkSubmission:rawBaseline},()=>{});
      assert(fs.readFileSync(rawCapture.path).equals(generated),'raw image capture must save exact artwork');
      // No raw image or turn markup, but the finished-image UI is present.
      // Recover ONLY one genuinely transparent, post-submit network image.
      main.innerHTML='<div><span role="button">Edit</span></div>';
      readyImages();
      controller.nextDraftPath=()=>path.join(root,'network-only.png');
      controller.saveGeneratedAsset=async()=>{throw Error('no image URL in the DOM');};
      const now=Date.now();
      const networkOnly=await ChatGPTController.prototype.captureGeneratedImage.call(controller,page,'test',{
        artworkSubmission:rawBaseline,networkObserver:{generationStartedAt:now-2000,assets:[
          {url:'https://example.test/reference-new.png',body:reference,requestAt:now-1000,metadata:await sharp(reference).metadata(),format:{ext:'.png',mime:'image/png'}},
          {url:'https://example.test/old-late.png',body:generated,requestAt:now-3000,metadata:await sharp(generated).metadata(),format:{ext:'.png',mime:'image/png'}},
          {url:'https://example.test/new-artwork.png',body:generated,requestAt:now-500,metadata:await sharp(generated).metadata(),format:{ext:'.png',mime:'image/png'}}
        ]}},()=>{});
      assert(fs.readFileSync(networkOnly.path).equals(generated),'network-only capture must recover the unique fresh transparent image');
      // Reproduce #594's reported 4 images / zero Edit controls / 4 network
      // responses. Real artwork is a plain image, with no role or card labels.
      main.innerHTML='<div><img src="https://example.test/old.png"></div><div><img src="https://example.test/ref-original.png"></div>';
      readyImages();
      const plainBaseline=createCaptureBaseline(readConversationArtwork());
      main.insertAdjacentHTML('beforeend','<div><img src="https://example.test/ref-resized.png"></div><div><img src="https://example.test/final-artwork.png"></div>');
      readyImages();
      const plain=readConversationArtwork();
      assert(plain.turns.length===0&&plain.editCount===0&&plain.imageCount===4,'live diagnostic fixture');
      assert(freshLoadedImages(plain,plainBaseline).map(i=>i.src).join(',')==='https://example.test/final-artwork.png,https://example.test/ref-resized.png','only fresh loaded images eligible');
      const now2=Date.now();
      controller.nextDraftPath=()=>path.join(root,'no-edit.png');
      controller.saveGeneratedAsset=async()=>{throw Error('network bytes should be used');};
      const finalAsset=(url,body,metadata)=>({url,body,metadata,requestAt:now2-10000,at:now2-5000,format:{ext:'.png',mime:'image/png'}});
      const plainCapture=await ChatGPTController.prototype.captureGeneratedImage.call(controller,page,'test',{
        artworkSubmission:plainBaseline,networkObserver:{generationStartedAt:now2-20000,assets:[
          finalAsset('https://example.test/old.png',generated,await sharp(generated).metadata()),
          finalAsset('https://example.test/ref-original.png',reference,await sharp(reference).metadata()),
          finalAsset('https://example.test/ref-resized.png',transcodedReference,await sharp(transcodedReference).metadata()),
          finalAsset('https://example.test/final-artwork.png',generated,await sharp(generated).metadata())
        ]}},()=>{});
      assert(fs.readFileSync(plainCapture.path).equals(generated),'four-response fixture must save finished artwork without Edit or assistant markup');
      main.innerHTML=priorMarkup;readyImages();
      // Verify the exact-source network fallback, even when direct fetch is unavailable.
      controller.nextDraftPath=()=>path.join(root,'network.png');
      controller.saveGeneratedAsset=async()=>{throw Error('signed URL expired');};
      const network = await ChatGPTController.prototype.captureGeneratedImage.call(
        controller,page,'test',{
          artworkSubmission:submission,
          networkObserver:{assets:[
            {url:'https://example.test/reference.png',body:reference,metadata:{width:800,height:1000},format:{ext:'.png',mime:'image/png'}},
            {url:'https://example.test/generated.png',body:generated,metadata:{width:800,height:1000},format:{ext:'.png',mime:'image/png'}}
          ]}
        },()=>{}
      );
      assert(fs.readFileSync(network.path).equals(generated),'network fallback must match the assistant image URL');
    } finally {
      if(previousLocation===undefined)delete global.location;else global.location=previousLocation;
      if(previousDocument===undefined)delete global.document;else global.document=previousDocument;
      if(previousStyle===undefined)delete global.getComputedStyle;else global.getComputedStyle=previousStyle;
      win.close();
    }

    console.log('ChatGPT generated-image guard smoke check passed.');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error(`ChatGPT generated-image guard smoke check failed: ${error.message || error}`);
  process.exitCode = 1;
});
