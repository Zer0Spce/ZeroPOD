const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');
const { ChatGPTController } = require('../src/main/chatgptController');
const {
  visuallyMatchesReference,
  normalizedImageDifference,
  collectAssistantImages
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

    // Simulate the live page: a user reference, a previous assistant image,
    // an unfinished image, and a newly generated assistant image.
    const assistant = {};
    const user = {};
    function image(src, owner, complete = true) {
      return {
        currentSrc: src, naturalWidth: 800, naturalHeight: 1000, complete,
        alt: 'image', closest: () => owner,
        getBoundingClientRect: () => ({ width: 300, height: 400 })
      };
    }
    assistant.querySelectorAll = () => [
      image('https://example.test/reference.png', user),
      image('https://example.test/old.png', assistant),
      image('https://example.test/partial.png', assistant, false),
      image('https://example.test/generated.png', assistant)
    ];
    const previousStyle = global.getComputedStyle;
    global.getComputedStyle = () => ({ display: 'block', visibility: 'visible', opacity: '1' });
    try {
      const candidates = collectAssistantImages(assistant, ['https://example.test/old.png']);
      assert(candidates.length === 1 && candidates[0].src.endsWith('/generated.png'),
        'only a loaded image owned by the new assistant message is eligible');

      // Even if the network observer contains the input image, the active
      // capture must wait for and save the assistant-owned image instead.
      const updates = [];
      const fetched = [];
      const savedPath = path.join(root, 'captured.png');
      const newTurn = {
        evaluate: async (fn, arg) => {
          if (fn === collectAssistantImages) return fn(assistant, arg);
          if (arg === undefined && fn.toString().includes('data-message-id')) return 'new-turn';
          return false;
        }
      };
      const page = {
        evaluate: async () => ['https://example.test/reference.png'],
        locator: (selector) => selector === '[data-message-author-role="assistant"]'
          ? { count: async () => 2, nth: () => newTurn }
          : { count: async () => 0 }
      };
      const controller = {
        projects: {
          read: () => ({ referencePath }),
          getProjectDir: () => root,
          update: (_id, patch) => updates.push(patch)
        },
        assertNoHumanGate: async () => {},
        saveGeneratedAsset: async (_page, src) => {
          fetched.push(src);
          fs.writeFileSync(savedPath, generated);
          return { savePath: savedPath, mime: 'image/png', metadata: await sharp(generated).metadata() };
        }
      };
      const captured = await ChatGPTController.prototype.captureGeneratedImage.call(
        controller, page, 'test', {
          count: 1, ids: new Set(['old-turn']),
          imageSources: new Set(['https://example.test/old.png']),
          networkObserver: { assets: [{ url: 'https://example.test/reference.png', body: reference }] }
        }, () => {}
      );
      assert(captured.path === savedPath && fetched.length === 1 && fetched[0].endsWith('/generated.png'),
        'network reference must never be selected instead of assistant artwork');
      assert(updates.some((patch) => patch.status === 'awaiting-review' && patch.generatedImagePath === savedPath),
        'verified artwork should reach review');
      assert(fs.readFileSync(savedPath).equals(generated), 'saved bytes must be the generated image');
    } finally {
      if (previousStyle === undefined) delete global.getComputedStyle;
      else global.getComputedStyle = previousStyle;
    }

    console.log('ChatGPT generated-image guard smoke check passed.');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error(`ChatGPT generated-image guard smoke check failed: ${error.message || error}`);
  process.exitCode = 1;
});
