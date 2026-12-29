import * as cheerio from 'cheerio';
import { fetch } from './fetch.js';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const GOV_BASE_URL = 'https://cn.govopendata.com/xinwenlianbo';
const CCTV_BASE_URL = 'https://tv.cctv.com/lm/xwlb';

function buildGovUrl(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${GOV_BASE_URL}/${y}${m}${d}/`;
}

function buildBaidayaUrl(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `https://baidaya.cn/api/xinwenlianbo/${y}-${m}-${d}`;
}

function buildCctvDayUrl(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${CCTV_BASE_URL}/day/${y}${m}${d}.shtml`;
}

function govHtmlToMarkdown(html, dateStr) {
  const $ = cheerio.load(html);
  const articles = $('article.content-section');
  if (!articles.length) return null;

  const lines = [];
  lines.push(`# ${dateStr} 新闻联播文字版`);
  lines.push('');
  lines.push(`> 来源：[cn.govopendata.com 新闻联播](${GOV_BASE_URL})`);
  lines.push('');

  let count = 0;
  articles.each((_, el) => {
    const $el = $(el);
    const title = $el.find('h2.content-heading').first().text().trim();
    const paras = [];
    $el.find('.content-body p').each((__, p) => {
      const t = $(p).text().trim();
      if (t) paras.push(t);
    });
    if (!title && !paras.length) return;
    count++;
    if (title) {
      lines.push(`## ${title}`);
      lines.push('');
    }
    paras.forEach((t) => {
      lines.push(t);
      lines.push('');
    });
  });

  if (!count) return null;
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

function jinaToMarkdown(text, dateStr) {
  // r.jina.ai 返回: 头部元信息 + "Markdown Content:" + 正文markdown
  const marker = 'Markdown Content:';
  const idx = text.indexOf(marker);
  if (idx === -1) return null;
  const body = text.slice(idx + marker.length).trim();
  if (!body) return null;
  // govopendata 未发布时返回"尚未更新"占位页，视为无内容，避免入库占位文件
  if (body.includes('尚未更新')) return null;

  const lines = [];
  lines.push(`# ${dateStr} 新闻联播文字版`);
  lines.push('');
  lines.push(`> 来源：[cn.govopendata.com 新闻联播](${GOV_BASE_URL})`);
  lines.push('');
  lines.push(body);
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

function baidayaToMarkdown(text, dateStr) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  const content = data && data.data && data.data.content;
  if (!content) return null;

  const lines = [];
  lines.push(`# ${dateStr} 新闻联播文字版`);
  lines.push('');
  lines.push(`> 来源：[baidaya.cn 新闻联播](https://baidaya.cn/xinwenlianbo)`);
  lines.push('');

  const paras = content.split(/\n{2,}/).map((s) => s.trim()).filter(Boolean);
  for (const p of paras) {
    if (/请不吝点赞|打赏支持明镜/.test(p)) continue;
    const m = p.match(/^【(.+?)】$/);
    if (m) {
      lines.push(`## ${m[1]}`);
      lines.push('');
    } else {
      lines.push(p);
      lines.push('');
    }
  }

  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchCctvPage(url) {
  const res = await fetch(url, {
    timeout: 15000,
    headers: { Referer: `${CCTV_BASE_URL}/` },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

// 央视网：day 页列出当日全部视频稿链接（第 1 条是导读页，其余是各条新闻）→ 逐页抓标题 + 正文
async function scrapeCctv(date, dateStr) {
  const dayUrl = buildCctvDayUrl(date);
  console.log(`Fetching: ${dateStr} -> ${dayUrl} (cctv)`);
  const dayHtml = await fetchCctvPage(dayUrl);
  const links = [];
  for (const m of dayHtml.matchAll(/href="(https:\/\/tv\.cctv\.com\/\d{4}\/\d{2}\/\d{2}\/VIDE\w+\.shtml)"/g)) {
    if (!links.includes(m[1])) links.push(m[1]);
  }
  if (links.length < 2) throw new Error(`day page has ${links.length} link(s), not published yet`);

  const [guideUrl, ...newsUrls] = links;

  let abstract = '';
  try {
    const $g = cheerio.load(await fetchCctvPage(guideUrl));
    abstract = $g('.nrjianjie_shadow p').map((_, el) => $g(el).text().trim()).get().filter(Boolean).join('\n\n');
  } catch (err) {
    console.log(`  cctv guide page failed: ${err.message}`);
  }

  const sections = [];
  let emptyCount = 0;
  for (const url of newsUrls) {
    let title = '';
    let body = '';
    for (let attempt = 1; attempt <= 2 && !title; attempt++) {
      try {
        const html = await fetchCctvPage(url);
        const $ = cheerio.load(html);
        title = $('div.tit').first().text().trim().replace(/^\[视频\]\s*/, '');
        const area = $('#content_area');
        area.find('script, style, iframe').remove();
        const paras = [];
        area.find('p').each((_, p) => {
          const t = $(p).text().trim();
          if (t) paras.push(t);
        });
        if (!paras.length) {
          const t = area.text().trim();
          if (t) paras.push(t);
        }
        body = paras.join('\n\n');
      } catch (err) {
        if (attempt === 2) console.log(`  cctv detail failed: ${url} (${err.message})`);
        else await sleep(2000);
      }
    }
    if (!title) continue;
    if (!body) emptyCount++;
    sections.push({ title, body });
  }

  // 校验门：央视改版或页面不全时宁可失败去走回退源
  if (sections.length < 8) throw new Error(`only ${sections.length} articles parsed (expect >= 8)`);
  if (emptyCount / sections.length > 0.3) throw new Error(`${emptyCount}/${sections.length} articles with empty body`);

  const lines = [];
  lines.push(`# ${dateStr} 新闻联播文字版`);
  lines.push('');
  lines.push(`> 来源：[央视网 新闻联播](${CCTV_BASE_URL}/)`);
  lines.push('');
  if (abstract) {
    lines.push('## 本期节目主要内容');
    lines.push('');
    lines.push(abstract);
    lines.push('');
  }
  for (const { title, body } of sections) {
    lines.push(`## ${title}`);
    lines.push('');
    if (body) {
      lines.push(body);
      lines.push('');
    }
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

async function scrapeDate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const dateStr = `${y}年${m}月${d}日`;

  // 数据源按顺序尝试：央视网官方 → govopendata直连 → baidaya → 代理1(allorigins) → 代理2(jina)
  // 央视网是权威源，本机与 GitHub Actions 机房均可直连（2026-12 起为首选；mrxwlb 域名已过期移除）
  // govopendata/baidaya 对机房IP 403（Cloudflare），机房只能靠代理，但公共代理不稳定，仅作回退
  // jina 拒绝类浏览器请求头(403)，需用极简头
  const govUrl = buildGovUrl(date);
  const sources = [
    { name: 'cctv', scrape: () => scrapeCctv(date, dateStr) },
    { name: 'govopendata', url: govUrl, toMd: govHtmlToMarkdown },
    { name: 'baidaya', url: buildBaidayaUrl(date), toMd: baidayaToMarkdown },
    {
      name: 'govopendata-proxy',
      url: `https://api.allorigins.win/raw?url=${encodeURIComponent(govUrl)}`,
      toMd: govHtmlToMarkdown,
      timeout: 45000,
    },
    {
      name: 'govopendata-jina',
      url: `https://r.jina.ai/${govUrl}`,
      toMd: jinaToMarkdown,
      timeout: 30000,
      rawHeaders: { 'User-Agent': 'Mozilla/5.0', 'Accept': '*/*' },
    },
  ];

  const MAX_ATTEMPTS = 3;

  for (const source of sources) {
    let md = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const retryNote = attempt > 1 ? ` (retry ${attempt}/${MAX_ATTEMPTS})` : '';
      try {
        if (source.scrape) {
          if (attempt > 1) console.log(`  Retrying ${source.name}${retryNote}`);
          md = await source.scrape();
        } else {
          console.log(`Fetching: ${dateStr} -> ${source.url} (${source.name})${retryNote}`);
          const res = await fetch(source.url, {
            headers: source.headers,
            rawHeaders: source.rawHeaders,
            timeout: source.timeout,
          });
          if (!res.ok) {
            console.log(`  HTTP ${res.status}`);
            if (attempt < MAX_ATTEMPTS) { await sleep(5000 * attempt); continue; }
            break;
          }
          const html = await res.text();
          md = source.toMd(html, dateStr);
        }
        if (!md) {
          console.log('  No content found');
          if (attempt < MAX_ATTEMPTS) { await sleep(5000 * attempt); continue; }
          break;
        }
        console.log(`  OK from ${source.name} (${md.length} chars)`);
        return { dateStr, md, slug: `${y}-${m}-${d}` };
      } catch (err) {
        console.error(`  Error: ${err.message}`);
        if (attempt < MAX_ATTEMPTS) { await sleep(5000 * attempt); continue; }
        break;
      }
    }
    console.log(`  Source ${source.name} exhausted, trying next source`);
  }

  console.log('  All sources failed, skipping');
  return null;
}

function getDateRange(startStr, endStr) {
  const dates = [];
  const current = new Date(startStr + 'T12:00:00');
  const end = new Date(endStr + 'T12:00:00');
  while (current <= end) {
    dates.push(new Date(current));
    current.setDate(current.getDate() + 1);
  }
  return dates;
}

async function main() {
  const contentDir = path.resolve(import.meta.dirname, '..', 'content');
  fs.mkdirSync(contentDir, { recursive: true });

  let startDate, endDate;

  const dateArg = process.argv[2];
  const rangeArg = process.argv[3];

  if (dateArg && /^\d{4}-\d{2}-\d{2}$/.test(dateArg)) {
    startDate = dateArg;
    endDate = rangeArg || dateArg;
  } else {
    const today = new Date();
    const y = today.getFullYear();
    const m = String(today.getMonth() + 1).padStart(2, '0');
    const d = String(today.getDate()).padStart(2, '0');
    startDate = `${y}-${m}-${d}`;
    endDate = startDate;
  }

  const dates = getDateRange(startDate, endDate);
  console.log(`Scraping ${dates.length} day(s): ${startDate} to ${endDate}\n`);

  let count = 0;
  for (const date of dates) {
    const result = await scrapeDate(date);
    if (result) {
      const filePath = path.join(contentDir, `${result.slug}.md`);
      fs.writeFileSync(filePath, result.md, 'utf-8');
      console.log(`  Saved: ${filePath}`);
      count++;
    }
    await new Promise(r => setTimeout(r, 1000));
  }

  console.log(`\nDone. Scraped ${count}/${dates.length} day(s).`);

  if (count < dates.length) {
    console.error(`Warning: ${dates.length - count} day(s) not scraped (HTTP 404 or no content)`);
    process.exitCode = 1;
  }
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  main().catch(console.error);
}

export { govHtmlToMarkdown, jinaToMarkdown, baidayaToMarkdown };
