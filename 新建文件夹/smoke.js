#!/usr/bin/env node
/**
 * 冒烟测试：起一个临时实例，走完「登录 → 建班 → 导名单 → 实名加入 → 交卷判分 → 统计 → 多教师隔离」。
 * 零依赖，Node 18+（用内置 fetch）。失败时进程退出码为 1。
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PORT = 8300 + Math.floor(Math.random() * 500);
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'qbank-smoke-'));
const ADMIN_PW = 'smoke-pass-' + Date.now();

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra !== undefined ? '  → ' + JSON.stringify(extra).slice(0, 200) : '')); }
}
async function api(p, body, token, method) {
  const res = await fetch(BASE + p, {
    method: method || (body ? 'POST' : 'GET'),
    headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}),
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

function loadBank() {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const m = html.match(/<script id="qb" type="application\/json">([\s\S]*?)<\/script>/);
  const data = JSON.parse(m[1].replace(/<\\\//g, '</'));
  const items = data.chapters.flatMap(c => c.items);
  const j = items.filter(q => q.t === 'j').slice(0, 30);
  const s = items.filter(q => q.t === 's').slice(0, 30);
  return {
    total: items.length,
    paper: j.concat(s),
    right: j.concat(s).map(q => ({ id: q.id, pick: q.a })),
    wrong: j.concat(s).map(q => ({ id: q.id, pick: q.t === 'j' ? !q.a : (q.a + 1) % 4 }))
  };
}

(async () => {
  const bank = loadBank();
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    env: Object.assign({}, process.env, { PORT: String(PORT), DATA_DIR: DATA, ADMIN_PASSWORD: ADMIN_PW }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = '';
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });

  try {
    for (let i = 0; i < 60; i++) {
      try { if ((await fetch(BASE + '/api/health')).ok) break; } catch (e) { /* 还没起来 */ }
      await new Promise(r => setTimeout(r, 250));
    }

    console.log('健康检查与鉴权');
    const health = await api('/api/health');
    ok('health 返回题库题数', health.body && health.body.bank === bank.total, health.body);
    ok('错误口令 401', (await api('/api/teacher/login', { username: 'admin', password: 'nope' })).status === 401);
    const login = await api('/api/teacher/login', { username: 'admin', password: ADMIN_PW });
    ok('管理员登录', login.status === 200 && !!login.body.token, login.body);
    const TOK = login.body.token;
    ok('无 token 访问后台 401', (await api('/api/classes')).status === 401);

    console.log('班级与名单');
    const cls = await api('/api/classes', { name: '冒烟班' }, TOK);
    ok('建班拿到 6 位码', cls.status === 200 && /^[A-Z0-9]{6}$/.test(cls.body.code), cls.body);
    const CODE = cls.body.code;
    const roster = await api(`/api/classes/${CODE}/students`, {
      students: [{ sid: 'S001', name: '张三' }, { sid: 'S002', name: '李四' }]
    }, TOK);
    ok('导入名单 2 人', roster.body && roster.body.added === 2, roster.body);
    ok('名单外学号被拒', (await api(`/api/classes/${CODE}/join`, { sid: 'S999', name: '路人' })).status === 403);
    ok('姓名不匹配被拒', (await api(`/api/classes/${CODE}/join`, { sid: 'S001', name: '李四' })).status === 403);
    const join = await api(`/api/classes/${CODE}/join`, { sid: 'S001', name: '张三' });
    ok('实名加入领到令牌', join.status === 200 && /^st_/.test(join.body.token), join.body);

    console.log('判分与防篡改');
    const good = await api(`/api/classes/${CODE}/submit`, {
      sid: 'S001', token: join.body.token, name: '张三', score: 150, right: 60, wrong: 0, used: 1200, answers: bank.right
    });
    ok('全对判 150 分', good.body && good.body.score === 150 && good.body.judged, good.body);
    ok('30 秒内重复提交 429', (await api(`/api/classes/${CODE}/submit`, {
      sid: 'S001', token: join.body.token, name: '张三', score: 150, answers: bank.right
    })).status === 429);
    const st2 = (await api(`/api/classes/${CODE}/join`, { sid: 'S002', name: '李四' })).body.token;
    const bad = await api(`/api/classes/${CODE}/submit`, {
      sid: 'S002', token: st2, name: '李四', score: 150, right: 60, wrong: 0, used: 60, answers: bank.wrong
    });
    ok('伪造分数被重判为 0', bad.body && bad.body.score === 0 && bad.body.tampered === true, bad.body);
    ok('学生令牌错误 403', (await api(`/api/classes/${CODE}/submit`, {
      sid: 'S001', token: 'st_forged', name: '张三', score: 10, answers: bank.right
    })).status === 403);
    const sum = await api(`/api/classes/${CODE}/summary`, null, TOK);
    ok('统计 2 条提交 + 1 条异常', sum.body && sum.body.count === 2 && sum.body.suspicious === 1, sum.body && {
      count: sum.body.count, suspicious: sum.body.suspicious, avg: sum.body.avgScore
    });

    console.log('学情报告与难度');
    const rep = await api('/api/reports', {
      code: CODE, sid: 'S001', name: '张三', token: join.body.token,
      mode: 'practice', label: '判断题训练', used: 95, answers: bank.right
    });
    ok('报告上传成功并被服务端重算', rep.status === 200 && rep.body.count === bank.right.length && rep.body.score === rep.body.right, rep.body);
    const bd = rep.body && rep.body.byD;
    ok('报告带难度分布且合计等于题量', !!bd && (bd[1].t + bd[2].t + bd[3].t) === rep.body.count, bd);
    const reps = await api('/api/reports?limit=10', null, TOK);
    ok('教师可查看报告列表', reps.status === 200 && reps.body.reports.length >= 1 && reps.body.total >= 1, reps.body && reps.body.total);
    const repDetail = await api('/api/reports/' + rep.body.id, null, TOK);
    ok('报告详情可查（含错题）', repDetail.status === 200 && repDetail.body.report.id === rep.body.id && Array.isArray(repDetail.body.wrong), repDetail.body && repDetail.body.report && repDetail.body.report.id);
    ok('报告接口需教师鉴权', (await api('/api/reports?limit=5')).status === 401);

    console.log('多教师隔离');
    ok('建教师账号', (await api('/api/users', { username: 'smoket', password: 'smoke123' }, TOK)).status === 200);
    const t2 = await api('/api/teacher/login', { username: 'smoket', password: 'smoke123' });
    const TOK2 = t2.body.token;
    const list2 = await api('/api/classes', null, TOK2);
    ok('教师看不到别人的班', list2.body && list2.body.classes.length === 0, list2.body);
    ok('教师访问他人班 403', (await api(`/api/classes/${CODE}/summary`, null, TOK2)).status === 403);
    ok('不能删除内置 admin', (await api('/api/users/admin', null, TOK, 'DELETE')).status === 400);

    console.log('静态页面');
    const page = await fetch(BASE + '/');
    const html = await page.text();
    ok('首页 200 且含题库', page.status === 200 && html.includes('"id":"c1-'), { status: page.status, size: html.length });
    ok('导入器支持数字实体（&#39; &#x..;）', /&#x\(\[0-9a-fA-F\]\+\)/.test(html) || html.includes('&#x([0-9a-fA-F]+);'),
       'openpyxl/部分生成器会把中文写成 &#39064; 形式，缺这条会导致导入失败');
    const ocrSources = (html.match(/name:'(jsDelivr|unpkg|npmmirror)'/g) || []).length;
    ok('OCR 至少 3 个备用源', ocrSources >= 3, ocrSources);
    ok('扫描入口支持 PDF 与多选', html.includes('accept="image/*,application/pdf"') && /id="fileInput"[^>]*multiple/.test(html));
    ok('拆题/校对/批量入库 UI 就位',
       html.includes('id="draftList"') && html.includes('id="btnImportAll"') && html.includes('function splitQuestions') && html.includes('function importDrafts'));
    ok('PDF 组件三源备用', (html.match(/build\/pdf\.min\.js/g) || []).length >= 3, (html.match(/build\/pdf\.min\.js/g) || []).length);
    ok('题目带难度字段（容易/中等/困难）', /"d":(1|2|3)/.test(html) && html.includes('id="qDiff"'), '难度标注');
    ok('收藏按钮显眼 + 页面提醒', html.includes('class="pill fav" id="qFav"') && html.includes('id="favTip"'), '收藏');
    ok('每题讲解模块（图文 / 动画配音 / 视频位）', html.includes('id="exSheet"') && html.includes('function exPlay') && html.includes('ex-video'), '讲解');
    ok('英文题干/选项（EN_BANK + 术语回退）', html.includes('var EN_BANK') && html.includes('function qOptsOf') && html.includes('EN 待补'), '英文题面');
    ok('知识地图刷题推荐', html.includes('function mapRecs') && html.includes('id="mapRec"') && html.includes('function recPractice'), '地图推荐');
    const srvSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    ok('版权署名四处齐全', html.includes('class="copy-foot"') && html.includes('class="copy-line"') && html.includes('name="copyright"') && html.includes('武汉商学院智能制造学院') && html.includes('盗用必究，侵权必究'), '版权');
    ok('章节练习上移 + 章节推进计划 + 地图考点计划', html.includes('id="btnChapters2"') && html.includes('id="chPlanCard"') && html.includes('function startChPlan') && html.includes('id="mpSheet"') && html.includes('function startMp') && !html.includes('data-go="chapters"'), '两份计划');
    ok('排行榜磁贴 + 页面 + 服务端接口', html.includes('data-go="rank-region"') && html.includes('data-go="rank-school"') && html.includes('id="view-rank"') && html.includes('id="rankTabs"') && srvSrc.includes("'/api/rank'"), '排行榜');
    ok('排行榜四层维度 + 模块口径', html.includes('id="rankDim"') && html.includes('data-rd="district"') && html.includes('function modOfTitle') && srvSrc.includes("const MODS = {") && srvSrc.includes("c.district") && srvSrc.includes("dim === 'district'"), '排行维度');
    ok('首页删除错题本/收藏夹磁贴，入口收敛到刷题方法', !html.includes('data-go="wrong"') && !html.includes('data-go="fav"') && html.includes('id="btnLists"') && html.includes('id="listTabs"'), '磁贴精简');
    ok('模拟考试上移 + 修理工专项（初级/高级）', html.includes('id="btnMock2"') && html.includes('data-go="trade"') && html.includes('id="tradeSheet"') && html.includes("data-lv=\"高级\""), '专项测试');
    ok('首页学习计划卡 + 十种刷题方法', html.includes('id="homePlanCard"') && html.includes('id="methodGrid"') && html.includes('var METHODS') && html.includes("id:'recite'") && html.includes('reveal: !!opt.reveal'), '首页方法');
    ok('学习计划三档（高一/高二/高三）', html.includes('var PLANS') && html.includes('data-plan="g1"') && html.includes('function startPlan'), '学习计划');
    ok('训练限时 + 所有模块可提前交卷', html.includes('id="trTime"') && html.includes('id="btnSubmit"') && html.includes("startSession('train'") && html.includes('limit: trLimit'), '限时训练');
    ok('交卷前漏答提醒（自定义弹层，非 confirm）', html.includes('id="gapSheet"') && html.includes('function askSubmit') && !html.includes("confirm('还有 "), '漏答提醒');
    ok('学情报告带刷题分析与建议', html.includes('function adviceOf') && html.includes('刷题分析与建议') && html.includes('adv-next'), '报告建议');
    ok('显示设置（字号自定义 + 语言切换）', html.includes('id="dispSheet"') && html.includes('--qfs') && html.includes('data-lang="en"') && html.includes('function applyDisp'), '显示设置');
    ok('每题解题思路（方法 + 步骤 + 易错）', html.includes('function solvePlan') && html.includes('var PLAN_DIM') && html.includes('solvePlanHTML'), '解题思路');
    ok('音色识别库 + 手动锁定', html.includes('var TTS_DB') && html.includes('function ttsClassify') && html.includes('id="ttsVoiceList"') && html.includes('ttsLocked'), '音色匹配');
    ok('自定义音色（音高 + 语速）', html.includes('id="ttsPitch"') && html.includes('data-voice="custom"'), '自定义音色');
    ok('教师后台可挂讲解视频', html.includes('id="edVideo"') && html.includes('qbank.media'), '讲解视频');
    ok('朗读功能就位（每题朗读 + 8 种男女声音色）', html.includes('id="qSpeak"') && html.includes('function ttsSpeak') && html.includes("name:'萝莉'") && html.includes("name:'大叔'") && html.includes('id="ttsSheet"'), '朗读');
    ok('教师后台带口令重置入口', html.includes('id="admReset"') && html.includes('admResetYes'), '重置入口');
    ok('知识地图就位（章节 → 板块 → 点亮）', html.includes('id="view-map"') && html.includes('function mapRender') && html.includes('data-mapn') && html.includes('map-chip'), '知识地图');
    ok('考试倒计时就位（考试日期 + 剩余天数 + 备考天数）', html.includes('id="examStrip"') && html.includes('EXAM_DEFAULT') && html.includes('备考第 '), '倒计时');
    ok('学情报告 UI 就位', html.includes('function renderReports') && html.includes('function finishReport') && html.includes('学情分析报告') && html.includes('data-tab="report"'));
    ok('相机入口带 capture 且 input 非 display:none',
       /id="fileCamera"[^>]*capture="environment"/.test(html) && html.includes('class="sr-file"') && !/id="fileInput"[^>]*hidden/.test(html));
  } catch (e) {
    fail++;
    console.log('  ✗ 异常中断: ' + e.message);
  } finally {
    child.kill('SIGKILL');
    fs.rmSync(DATA, { recursive: true, force: true });
  }

  console.log(`\n${pass} 通过 / ${fail} 失败`);
  if (fail) { console.log('--- 服务端日志 ---\n' + log.slice(-1500)); process.exit(1); }
})().catch(e => { console.error(e); process.exit(1); });
