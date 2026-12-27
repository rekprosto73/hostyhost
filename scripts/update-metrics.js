import fs from 'fs';
import https from 'https';
import { config } from 'dotenv';

config();

const UPTIMEROBOT_API_KEY = process.env.UPTIMEROBOT_API_KEY;
const GLOBALPING_TOKEN = process.env.GLOBALPING_TOKEN;

const MONITOR_IDS = {
  hosting: {
    'SpaceWeb': '805075900',
    'Webhost1': '805075549',
    'Timeweb': '805075543',
    'Beget': '805075547',
    'Reg.ru': '805075546',
    'Ipipe': '805075548',
  },
  vps: {
    'SpaceWeb VPS': '805075541',
    'Webhost1 VDS': '805075550',
    'Timeweb Cloud': '805075542',
    'Beget VPS': '805075544',
    'Reg.ru Cloud': '805075545',
    'Ipipe VPS': '805075551',
  }
};

function measureTTFB(url, attempts = 5) {
  return new Promise(async (resolve) => {
    const results = [];
    console.log(`\n  📡 Measuring ${url} (${attempts} attempts)...`);
    for (let i = 0; i < attempts; i++) {
      const ttfb = await new Promise((res) => {
        const start = Date.now();
        const req = https.get(url, {
          timeout: 10000,
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'ru-RU,ru;q=0.9,en;q=0.8',
          }
        }, (response) => {
          const ttfb = Date.now() - start;
          response.destroy();
          response.resume();
          res(ttfb);
        });
        req.on('timeout', () => { req.destroy(); res(9999); });
        req.on('error', () => res(9999));
      });
      console.log(`     Attempt ${i + 1}: ${ttfb} ms${ttfb > 500 ? ' ✗ (ignored)' : ' ✓'}`);
      if (ttfb <= 500) results.push(ttfb);
      if (i < attempts - 1) await new Promise(r => setTimeout(r, 1000));
    }
    if (results.length === 0) {
      console.log(`     ⚠ No valid measurements — keeping old value`);
      resolve(null);
    } else {
      const minTTFB = Math.min(...results);
      console.log(`     ✓ Final TTFB: ${minTTFB} ms (min of ${results.length} valid)`);
      resolve(minTTFB);
    }
  });
}

async function measureTTFBGlobalping(url) {
  try {
    const hostname = new URL(url).hostname;
    console.log(`  🌍 Globalping: measuring ${hostname} from Russia (3 cities)…`);

    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': 'HostyHost/1.0',
      'Accept-Encoding': 'gzip',
    };
    if (GLOBALPING_TOKEN) {
      headers['Authorization'] = `Bearer ${GLOBALPING_TOKEN}`;
    }

    const RU_CITIES = [
      { country: 'RU', city: 'Moscow' },
      { country: 'RU', city: 'Saint Petersburg' },
      { country: 'RU', city: 'Yekaterinburg' },
    ];

    const createRes = await fetch('https://api.globalping.io/v1/measurements', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        type: 'http',
        target: hostname,
        locations: RU_CITIES,
        limit: RU_CITIES.length,
      }),
    });

    if (!createRes.ok) {
      const errText = await createRes.text();
      console.log(`     ⚠ Globalping API error: ${createRes.status} — ${errText.slice(0, 200)}`);
      return null;
    }

    const { id } = await createRes.json();

    for (let i = 0; i < 20; i++) {
      await new Promise(r => setTimeout(r, 700));
      const res = await fetch(`https://api.globalping.io/v1/measurements/${id}`);
      const data = await res.json();

      if (data.status === 'in-progress') continue;

      if (data.status === 'finished') {
        const ttfs = data.results
          .map(r => r.result?.timings?.firstByte)
          .filter(t => typeof t === 'number' && t > 0);

        if (ttfs.length === 0) {
          console.log(`     ⚠ No valid results`);
          return null;
        }

        ttfs.sort((a, b) => a - b);
        const median = ttfs[Math.floor(ttfs.length / 2)];
        console.log(`     📊 Measurements: ${ttfs.join(', ')} ms → median: ${median} ms`);
        return median;
      }

      if (data.status === 'failed') {
        console.log(`     ⚠ Globalping failed`);
        return null;
      }
    }

    console.log(`     ⚠ Globalping timeout`);
    return null;
  } catch (error) {
    console.log(`     ⚠ Globalping error: ${error.message}`);
    return null;
  }
}

async function getUptimeFromAPI(monitorIds) {
  if (!UPTIMEROBOT_API_KEY) {
    console.log('⚠️  UPTIMEROBOT_API_KEY не задан — аптайм не обновлён');
    return {};
  }
  const response = await fetch('https://api.uptimerobot.com/v2/getMonitors', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      api_key: UPTIMEROBOT_API_KEY,
      format: 'json',
      logs: 0,
      custom_uptime_ratios: '30',
    }),
  });
  const data = await response.json();
  const result = {};
  if (data.monitors) {
    for (const m of data.monitors) {
      result[m.friendly_name] = parseFloat(m.custom_uptime_ratio);
    }
  }
  return result;
}

function normalizeTTFB(ms) {
  return Math.max(0, Math.min(10, 10 - (ms - 100) / 40));
}

function normalizeUptime(pct) {
  return Math.max(0, Math.min(10, (pct - 95) * 2));
}

function normalizePrice(priceRub) {
  return Math.max(0, Math.min(10, 10 - (priceRub - 50) / 95));
}

function calculateScore(ttfb, uptime, price) {
  return (normalizeTTFB(ttfb) * 0.4 + normalizeUptime(uptime) * 0.35 + normalizePrice(price) * 0.25);
}

async function updateFile(filePath, monitorIds) {
  const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const uptimes = await getUptimeFromAPI(Object.values(monitorIds));

  for (const item of data) {
    console.log(`\n📊 ${item.name}:`);

    // Локальный TTFB (используется как RU-TTFB, т.к. Globalping блокируется некоторыми хостингами)
    const newTTFB = await measureTTFB(item.url);
    if (newTTFB !== null) {
      item.ttfb = newTTFB;
      item.ttfb_ru = newTTFB; // Используем локальный замер как RU-TTFB
    } else {
      console.log(`     Keeping old TTFB: ${item.ttfb} ms`);
    }

    // Globalping замер (для информации, но не используется в рейтинге)
    const ttfbGP = await measureTTFBGlobalping(item.url);
    if (ttfbGP !== null) {
      item.ttfb_globalping = ttfbGP;
      console.log(`     📊 Globalping reference: ${ttfbGP} ms`);
    }

    // Uptime
    if (uptimes[item.name]) {
      item.uptime = uptimes[item.name].toFixed(2) + '%';
    }

    // Цена и рейтинг
    const priceMatch = item.price.match(/(\d+)/);
    const priceRub = priceMatch ? parseInt(priceMatch[1]) : 500;
    const uptimePct = parseFloat(item.uptime) || 99.9;
    item.score = parseFloat(calculateScore(item.ttfb_ru, uptimePct, priceRub).toFixed(1));

    console.log(`     → Score: ${item.score}/10 (Local: ${item.ttfb}ms, RU: ${item.ttfb_ru}ms, Uptime: ${item.uptime}, Price: ${priceRub}₽)`);
  }

  fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
  console.log(`\n✅ ${filePath} обновлён`);
}

async function main() {
  console.log('🔄 Запуск обновления метрик...');
  await updateFile('src/data/hosting.json', MONITOR_IDS.hosting);
  await updateFile('src/data/vps.json', MONITOR_IDS.vps);
  console.log('\n✅ Готово');
}

main().catch(console.error);
