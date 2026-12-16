const assert = require('node:assert/strict');
const { chromium } = require('playwright');

async function verify() {
  const url = new URL(process.argv[2]);
  const get = async (file) => {
    const route = new URL(file, url);
    route.search = url.search;
    const result = await fetch(route);
    assert.equal(result.status, 200, file);
    return result.json();
  };
  const [graph, lessons, settings] = await Promise.all([
    get('knowledge-graph.json'), get('code-lessons.json'), get('config.json'),
  ]);
  assert.equal(graph.nodes.length, 1536);
  assert.equal(graph.tour.length, 9);
  assert.equal(Object.keys(lessons.files).length, 638);
  assert.equal(settings.outputLanguage, 'id');
  console.log('HTTP: graf, pelajaran, dan konfigurasi tersedia.');

  const browser = await chromium.launch({headless: true, chromiumSandbox: false});
  try {
    const page = await browser.newPage({viewport: {width: 1440, height: 900}});
    await page.addInitScript(() => localStorage.setItem('ua-onboarding-dismissed-v1', '1'));
    await page.route('**/*', route => route.request().url().startsWith(url.origin + '/') ? route.continue() : route.abort());
    await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.getByRole('button', {name:'Start Tour', exact: true}).click({timeout:20000});
    for (const [i, step] of graph.tour.entries()) {
      await page.getByRole('heading', {name:step.title,exact:true}).waitFor({timeout:5000});
      if (i < graph.tour.length - 1) await page.getByRole('button',{name:'Next',exact:true}).click({timeout:5000});
    }
    console.log('Chromium: 9 langkah tur dapat dibuka berurutan.');
  } finally {
    await browser.close();
  }
}

verify().catch(error => {
  console.error(error.message.replace(/([?&]token=)[\w-]+/g, '$1[disimpan]'));
  process.exitCode = 1;
});
