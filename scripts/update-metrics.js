import fs from 'fs';
import https from 'https';
import { config } from 'dotenv';

config(); // Загружает переменные из .env

// ===== НАСТРОЙКИ =====
const UPTIMEROBOT_API_KEY = process.env.UPTIMEROBOT_API_KEY;

// Соответствие: имя провайдера → ID монитора UptimeRobot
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

// ===== ФУНКЦИИ ЗАМЕРА =====

/**
 * Измеряет TTFB с 5 попытками, берёт минимум из валидных (≤500 мс).
 * Если все попытки неудачные — возвращает null (старое значение сохраняется).
 */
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
          response.destroy(); // Закрываем соединение сразу после headers
          response.resume();  // Освобождаем память
          res(ttfb);
        });
        req.on('timeout', () => { req.destroy(); res(9999); });
        req.on('error', () => res(9999));
      });
      
      console.log(`     Attempt ${i + 1}: ${ttfb} ms${ttfb > 500 ? ' ✗ (ignored)' : ' ✓'}`);
      
      // Сохраняем только валидные замеры (≤500 мс)
      if (ttfb <= 500) {
        results.push(ttfb);
      }
      
      // Пауза 1 сек между попытками (кроме последней)
      if (i < attempts - 1) {
        await new Promise(r => setTimeout(r, 1000));
      }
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

// ===== НОРМАЛИЗАЦИЯ И РЕЙТИНГ =====

function normalizeTTFB(ms) {
  // 100мс = 10 баллов, 500мс = 0 баллов
  return Math.max(0, Math.min(10, 10 - (ms - 100) / 40));
}

function normalizeUptime(pct) {
  // 99.99% = 10, 99.9% = 9, 99% = 7, 98% = 4
  return Math.max(0, Math.min(10, (pct - 95) * 2));
}

function normalizePrice(priceRub) {
  // 50₽ = 10, 500₽ = 5, 1000₽ = 0
  return Math.max(0, Math.min(10, 10 - (priceRub - 50) / 95));
}

function calculateScore(ttfb, uptime, price) {
  const ttfbScore = normalizeTTFB(ttfb);
  const uptimeScore = normalizeUptime(uptime);
  const priceScore = normalizePrice(price);
  // Формула: TTFB 40% + Аптайм 35% + Цена 25%
  return (ttfbScore * 0.4 + uptimeScore * 0.35 + priceScore * 0.25);
}

// ===== ОБНОВЛЕНИЕ JSON =====

async function updateFile(filePath, monitorIds) {
  const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const uptimes = await getUptimeFromAPI(Object.values(monitorIds));

  for (const item of data) {
    console.log(`\n📊 ${item.name}:`);
    
    // Замер TTFB (5 попыток, минимум из валидных)
    const newTTFB = await measureTTFB(item.url);
    
    if (newTTFB !== null) {
      item.ttfb = newTTFB;
    } else {
      console.log(`     Keeping old TTFB: ${item.ttfb} ms`);
    }

    // Аптайм из UptimeRobot (если есть ключ)
    if (uptimes[item.name]) {
      item.uptime = uptimes[item.name].toFixed(2) + '%';
    }

    // Цена в рублях (парсим из строки "от 99 ₽/мес")
    const priceMatch = item.price.match(/(\d+)/);
    const priceRub = priceMatch ? parseInt(priceMatch[1]) : 500;

    // Пересчёт рейтинга
    const uptimePct = parseFloat(item.uptime) || 99.9;
    item.score = parseFloat(calculateScore(item.ttfb, uptimePct, priceRub).toFixed(1));
    
    console.log(`     → Score: ${item.score}/10 (TTFB: ${item.ttfb}ms, Uptime: ${item.uptime}, Price: ${priceRub}₽)`);
  }

  fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
  console.log(`\n✅ ${filePath} обновлён`);
}

// ===== ГЛАВНАЯ =====

async function main() {
  console.log('🔄 Запуск обновления метрик...');
  await updateFile('src/data/hosting.json', MONITOR_IDS.hosting);
  await updateFile('src/data/vps.json', MONITOR_IDS.vps);
  console.log('\n✅ Готово');
}

main().catch(console.error);
