const fetch = require('node-fetch');
const dayjs = require('dayjs');
const utc = require('dayjs/plugin/utc');
const timezone = require('dayjs/plugin/timezone');

const sendEmail = require('./sendEmail');
const emailHtml = require('./emailHtml');
const { buildContent } = require('./content');
const { renderLayout } = require('./layouts');
const { renderHtmlToPng } = require('./render');
const { readLastSent, writeLastSent } = require('./sentState');
const { getHuangli } = require('./huangli');

// 给dayjs添加时区选项
dayjs.extend(utc);
dayjs.extend(timezone);

const {
  fromDisplayText,
  fromDisplaySubText,
  user,
  recipients,
  weatherKey,
  weatherApiHost,
  type,
  tianXingKey,
  startDay,
  city,
  signature,
  loveName,
  themeName,
  layout,
} = require('./config');

const TZ = 'Asia/Shanghai';
const WEEKDAYS = [
  '星期日',
  '星期一',
  '星期二',
  '星期三',
  '星期四',
  '星期五',
  '星期六',
];

// 单个请求的超时时间。GitHub 的 runner 偶尔会遇到连接卡死的情况：
// 请求发出去以后一直不返回，直到十几分钟后才被 ECONNRESET 打断。
// 那一次运行就整个废掉了（某位收件人当天收不到邮件）。所以这里强制加超时。
const FETCH_TIMEOUT_MS = 15000;
// 网络类错误的重试次数（不含首次）。两次重试最多多花 15+15+1.5 秒。
const FETCH_RETRY = 2;

/** 单次请求：带超时，并把「业务错误」和「网络错误」区分开 */
async function fetchJsonOnce(url, name, headers) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(url, { signal: controller.signal, headers });
  } catch (e) {
    // 超时或被对端重置，都属于网络问题，可以重试
    const reason =
      e.name === 'AbortError'
        ? `超过 ${FETCH_TIMEOUT_MS / 1000} 秒没有响应`
        : e.message;
    throw new Error(`${name} 请求失败：${reason}`);
  } finally {
    clearTimeout(timer);
  }

  let data;
  try {
    // 读 body 也可能卡住，所以还要一个超时
    const bodyTimer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      data = await res.json();
    } finally {
      clearTimeout(bodyTimer);
    }
  } catch (e) {
    // 读取阶段失败（包括超时）也当作网络问题，交给上层重试
    throw new Error(`${name} 返回的不是合法 JSON（HTTP ${res.status}）`);
  }

  if (!res.ok || String(data.code) !== '200') {
    const err = new Error(
      `${name} 接口异常（HTTP ${res.status}）：${JSON.stringify(data)}`
    );
    // 接口明确返回了错误码（比如 key 失效、参数不对），重试没有意义
    err.business = true;
    throw err;
  }
  return data;
}

/**
 * 请求 JSON 接口，并校验业务状态码。
 * 和风天气成功返回 { code: '200' }，天行数据成功返回 { code: 200 }。
 *
 * 支持超时与有限次重试：runner 上和风接口偶发 read ECONNRESET，
 * 不重试的话那一次运行就白跑了。
 */
async function fetchJson(url, name, headers) {
  let lastErr;
  for (let attempt = 0; attempt <= FETCH_RETRY; attempt += 1) {
    try {
      return await fetchJsonOnce(url, name, headers);
    } catch (e) {
      lastErr = e;
      if (e.business) throw e; // 业务错误不重试
      if (attempt < FETCH_RETRY) {
        const waitMs = 500 * 2 ** attempt;
        console.error(
          `[每日提醒] ${name} 第 ${attempt + 1} 次请求失败（${
            e.message
          }），${waitMs} 毫秒后重试`
        );
        await new Promise((r) => setTimeout(r, waitMs));
      }
    }
  }
  throw lastErr;
}

// 和风天气自 2026 年起停用了 devapi / api / geoapi 公共域名，
// 所有请求都要走账号专属的 API Host，并通过请求头携带 API KEY。
const QWEATHER_BASE = `https://${weatherApiHost}`;
const QWEATHER_HEADERS = { 'X-QW-Api-Key': weatherKey };

/** 按 LocationID 反查城市名（失败返回空字符串，不影响主流程） */
async function lookupCity(locationId) {
  try {
    const geoData = await fetchJson(
      `${QWEATHER_BASE}/geo/v2/city/lookup?location=${encodeURIComponent(locationId)}`,
      '和风天气-城市查询',
      QWEATHER_HEADERS
    );
    const first = (geoData.location || [])[0] || {};
    return first.name || '';
  } catch (e) {
    console.error('[每日提醒] 城市名获取失败，已忽略：', e.message);
    return '';
  }
}

async function init() {
  try {
    // 计算日期：两端都按北京时间「当天 00:00」对齐
    const now = dayjs().tz(TZ);
    const dateKey = now.format('YYYY-MM-DD');

    // TEMP-DEBUG: 核对 runner 上的 WEATHER_API_HOST
    console.log('[DEBUG] host-len=' + weatherApiHost.length + ' host-sha=' + require('crypto').createHash('sha256').update(weatherApiHost).digest('hex').slice(0, 16));
    try {
      const r = await fetch(`https://${weatherApiHost}/v7/weather/3d?location=101010100`, { headers: { 'X-QW-Api-Key': 'BOGUSKEY123' } });
      console.log('[DEBUG] bogus status=' + r.status + ' body=' + (await r.text()).slice(0, 160));
    } catch (e) { console.log('[DEBUG] bogus err=' + e.message); }

    // 今天已经发过就直接跳过。
    // 工作流里配了好几个时间点，前一档被延迟或丢弃时后一档能补上；
    // 靠这个标记保证一天仍然只发一封。FORCE_SEND=1 可以强制重发（调试用）。
    const lastSent = readLastSent();
    if (lastSent === dateKey && process.env.FORCE_SEND !== '1') {
      console.log(
        `[每日提醒] ${dateKey} 已经发过了（见 .last-sent），本次跳过。` +
          `想强制重发就把环境变量 FORCE_SEND 设为 1。`
      );
      return;
    }

    // 天气、生活指数、城市名都按 LocationID 缓存，同城只请求一次
    const weatherCache = new Map();
    const lifeCache = new Map();
    const cityCache = new Map();

    /** 取某个 LocationID 的天气预报 */
    async function getWeather(id) {
      if (weatherCache.has(id)) return weatherCache.get(id);
      const data = await fetchJson(
        `${QWEATHER_BASE}/v7/weather/3d?location=${encodeURIComponent(id)}`,
        '和风天气-天气预报',
        QWEATHER_HEADERS
      );
      weatherCache.set(id, data);
      return data;
    }

    /** 取某个 LocationID 的生活指数 */
    async function getLife(id) {
      if (lifeCache.has(id)) return lifeCache.get(id);
      const data = await fetchJson(
        `${QWEATHER_BASE}/v7/indices/1d?location=${encodeURIComponent(id)}&type=${encodeURIComponent(type)}`,
        '和风天气-生活指数',
        QWEATHER_HEADERS
      );
      lifeCache.set(id, data);
      return data;
    }

    /** 按 LocationID 反查城市名（失败返回空串），同样按 ID 缓存 */
    async function getCityName(id) {
      if (!id) return '';
      if (cityCache.has(id)) return cityCache.get(id);
      const name = await lookupCity(id);
      cityCache.set(id, name);
      return name;
    }

    // 土味情话：拿不到就整块不显示（失败不影响主流程）
    let loveWord = '';
    try {
      const loveData = await fetchJson(
        `https://apis.tianapi.com/caihongpi/index?key=${tianXingKey}`,
        '天行数据-土味情话'
      );
      loveWord = (loveData.result && loveData.result.content) || '';
      // 天行有时返回带 XXX 占位符的模板句（XXX 本意是让对方填名字），
      // 直接显示出来会很出戏，这里统一替换掉。
      loveWord = loveWord.replace(/XXX|XX+|xx+|某某/g, loveName);
    } catch (e) {
      console.error('[每日提醒] 土味情话获取失败，已忽略：', e.message);
    }

    // 计算日期：两端都按北京时间「当天 00:00」对齐
    const lovingDays = now
      .startOf('day')
      .diff(dayjs.tz(startDay, TZ).startOf('day'), 'days');
    const dateText = `${now.format('YYYY年M月D日 HH:mm')} ${WEEKDAYS[now.day()]}`;

    // TA 的天气拿不到不该影响整封邮件，所以单独包一层（失败记为 null）
    const taFailed = new Set();

    /** 取某个 LocationID 的 TA 天气（只要天气情况，不带生活指数） */
    async function getTaWeather(id) {
      if (!id || taFailed.has(id)) return null;
      try {
        return await getWeather(id);
      } catch (e) {
        console.error(`[每日提醒] TA城市(${id})天气获取失败，已忽略：`, e.message);
        taFailed.add(id);
        return null;
      }
    }

    // 黄历：本地推算，不请求接口。取不到就不显示这一块，不影响主流程。
    let huangli = null;
    try {
      huangli = getHuangli({
        year: now.year(),
        month: now.month() + 1,
        date: now.date(),
      });
    } catch (e) {
      console.error('[每日提醒] 黄历推算失败，已忽略：', e.message);
    }

    let okCount = 0;
    const failed = [];

    // 把解析结果打出来：万一 MAIL_TO 写错，日志里能立刻看出来
    console.log(
      `[每日提醒] 共 ${recipients.length} 位收件人：` +
        recipients
          .map(
            (p) =>
              `${p.to}（我=${p.myCity || p.myLocation}，TA=${p.taCity || p.taLocation || '无'}）`
          )
          .join('；')
    );

    for (const person of recipients) {
      try {
        // 「我」的天气和生活指数按收件人各自的城市取
        const weatherData = await getWeather(person.myLocation);
        const lifeData = await getLife(person.myLocation);
        // 自己那栏的城市名：配置里写了就用，否则按 LocationID 反查
        const myCity =
          person.myCity || (await getCityName(person.myLocation)) || city;

        // TA 的天气：失败只是不显示这一块
        const taWeatherData = await getTaWeather(person.taLocation);
        const personTaCity =
          person.taCity || (await getCityName(person.taLocation));

        const content = buildContent({
          weatherData,
          lifeData,
          taWeatherData,
          taCity: personTaCity,
          lovingDays,
          city: myCity,
          loveWord,
          signature,
          dateText,
          themeName,
          huangli,
        });

        // 生成卡片图；失败就退回纯文字邮件，保证每天都有邮件
        // 版式由 MAIL_LAYOUT 决定：留空则按天数每天自动换一种（见 layouts.js）
        const picked = renderLayout(layout, content);
        const htmlPage = picked.html;
        let htmlStr;
        let attachments;
        try {
          const png = await renderHtmlToPng(htmlPage, {
            width: 720,
            scale: 2,
            format: 'jpeg',
            quality: 85,
          });
          attachments = [
            {
              filename: `每日提醒-${now.format('YYYY-MM-DD')}.jpg`,
              content: png,
              cid: 'daily-card',
            },
          ];
          // 正文只放这张图，点开就是完整内容
          htmlStr =
            '<div><img src="cid:daily-card" alt="每日提醒" style="width:100%;max-width:720px" /></div>';
        } catch (e) {
          console.error('[每日提醒] 卡片图生成失败，改为发送文字邮件：', e.message);
          htmlStr = emailHtml(content);
        }

        // 分别单独发送：每个人只看到自己的地址，互相不可见
        await sendEmail({
          from: fromDisplayText,
          to: person.to,
          subject: fromDisplaySubText,
          html: htmlStr,
          attachments,
        });

        okCount += 1;
        console.log(
          `[每日提醒] 已发送至 ${person.to}，今天是在一起的第 ${lovingDays} 天（版式 ${picked.name}）`
        );
      } catch (e) {
        // 单个收件人失败不影响其他人
        console.error(`[每日提醒] 发送至 ${person.to} 失败：`, e.message);
        failed.push(`${person.to}（${e.message}）`);
      }
    }

    if (failed.length) {
      throw new Error(
        `${failed.length}/${recipients.length} 个收件人发送失败：${failed.join('；')}`
      );
    }
    if (!okCount) throw new Error('没有配置任何收件人（MAIL_TO 为空）');

    // 全部成功才落标记，这样中途失败的那一档不会把当天算成「已发」，
    // 后面几档 cron 还有机会补发。
    writeLastSent(dateKey);
    console.log(`[每日提醒] 已记录发送日期 ${dateKey}（写入 .last-sent）`);
  } catch (e) {
    // 先打印真实错误，保证 Actions 日志里能看到原因
    console.error('[每日提醒] 发送失败：', e);

    // 发送邮件给自己提示（这一步失败不能再把进程带崩）
    try {
      await sendEmail({
        from: '报错啦',
        to: user,
        subject: '定时邮件-报错提醒',
        html: `请查看 github actions<br><br><pre>${String(
          (e && e.stack) || e
        )}</pre>`,
      });
    } catch (inner) {
      console.error('[每日提醒] 报错提醒邮件也发送失败：', inner);
    }

    // 让 GitHub Actions 显示为失败，而不是绿色成功
    process.exitCode = 1;
  }
}

init();
