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

// ─── Локальный TTFB (с GitHub runner) ────────────────────────────────────────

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

// ─── Globalping TTFB (eyeball-network RU) с медианой при аномалиях ───────────

async function measureTTFBGlobalping(url, location = 'RU') {
  const ANOMALY_THRESHOLD = 500; // мс — порог аномалии
  const ANOMALY_ATTEMPTS = 3;    // количество замеров при аномалии

  try {
    const hostname = new URL(url).hostname;
    console.log(`  🌍 Globalping: measuring ${hostname} from ${location} (eyeball-network)…`);

    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': 'HostyHost/1.0',
      'Accept-Encoding': 'gzip',
    };
    if (GLOBALPING_TOKEN) {
      headers['Authorization'] = `Bearer ${GLOBALPING_TOKEN}`;
    }

    // Первый замер
    const firstTtfb = await doGlobalpingMeasurement(hostname, headers, location);

    if (firstTtfb === null) {
      console.log(`     ⚠ Globalping: no valid result`);
      return null;
    }

    // Если аномалия — делаем ещё 2 замера и берём медиану
    if (firstTtfb > ANOMALY_THRESHOLD) {
      console.log(`     ⚠ Anomaly detected: ${firstTtfb} ms — doing ${ANOMALY_ATTEMPTS} measurements for median`);

      const measurements = [firstTtfb];

      for (let i = 1; i < ANOMALY_ATTEMPTS; i++) {
        await new Promise(r => setTimeout(r, 1500));
        const ttfb = await doGlobalpingMeasurement(hostname, headers, location);
        if (ttfb !== null) {
          measurements.push(ttfb);
        }
      }

      // Берём медиану
      measurements.sort((a, b) => a - b);
      const median = measurements[Math.floor(measurements.length / 2)];
      console.log(`     📊 Measurements: ${measurements.join(', ')} ms → median: ${median} ms`);
      return median;
    }

    // Нормальное значение — возвращаем сразу
    console.log(`     ✓ Globalping RU TTFB: ${firstTtfb} ms`);
    return firstTtfb;
  } catch (error) {
    console.log(`     ⚠ Globalping error: ${error.message}`);
    return null;
  }
}

// Вспомогательная функция для одного замера Globalping
async function doGlobalpingMeasurement(hostname, headers, location) {
  const createRes = await fetch('https://api.globalping.io/v1/measurements', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      type: 'http',
      target: hostname,
      locations: [{ magic: `${location}+eyeball-network` }],
      limit: 1,
    }),
  });

  if (!createRes.ok) {
    const errText = await createRes.text();
    console.log(`     ⚠ Globalping API error: ${createRes.status} — ${errText.slice(0, 200)}`);
    return null;
  }

  const { id } = await createRes.json();

  for (let i = 0; i < 15; i++) {
    await new Promise(r => setTimeout(r, 700));
    const res = await fetch(`https://api.globalping.io/v1/measurements/${id}`);
    const data = await res.json();

    if (data.status === 'in-progress') continue;

    if (data.status === 'finished') {
      const r = data.results?.[0]?.result;
      const firstByte = r?.timings?.firstByte;

      if (typeof firstByte === 'number' && firstByte > 0) {
        return firstByte;
      }

      console.log(`     ⚠ No timings.firstByte in result`);
      return null;
    }

    console.log(`     ⚠ Globalping status: ${data.status}`);
    return null;
  }

  return null;
}

// ─── UptimeRobot ─────────────────────────────────────────────────────────────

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

// ─── Нормализация и расчёт рейтинга ──────────────────────────────────────────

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

// ─── Обновление JSON-файла ───────────────────────────────────────────────────

async function updateFile(filePath, monitorIds) {
  const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const uptimes = await getUptimeFromAPI(Object.values(monitorIds));

  for (const item of data) {
    console.log(`\n📊 ${item.name}:`);

    // Локальный TTFB
    const newTTFB = await measureTTFB(item.url);
    if (newTTFB !== null) {
      item.ttfb = newTTFB;
    } else {
      console.log(`     Keeping old TTFB: ${item.ttfb} ms`);
    }

    // RU TTFB через Globalping (с медианой при аномалиях)
    const ttfbRU = await measureTTFBGlobalping(item.url, 'RU');
    if (ttfbRU !== null) {
      item.ttfb_ru = ttfbRU;
    } else {
      // Fallback только при полном отказе Globalping
      item.ttfb_ru = item.ttfb;
      console.log(`     ⚠ Using global TTFB as fallback: ${item.ttfb_ru} ms`);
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

    console.log(`     → Score: ${item.score}/10 (Global: ${item.ttfb}ms, RU: ${item.ttfb_ru}ms, Uptime: ${item.uptime}, Price: ${priceRub}₽)`);
  }

  fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
  console.log(`\n✅ ${filePath} обновлён`);
}

// ─── Запуск ──────────────────────────────────────────────────────────────────

async function main() {
  console.log('🔄 Запуск обновления метрик...');
  await updateFile('src/data/hosting.json', MONITOR_IDS.hosting);
  await updateFile('src/data/vps.json', MONITOR_IDS.vps);
  console.log('\n✅ Готово');
}

main().catch(console.error);
