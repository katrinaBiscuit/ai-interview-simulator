/**
 * 回声判定单元自检：node scripts/check-textguard.mjs
 */
import { isLikelyEcho, joinSpokenText, stripEchoPrefix, dedupeRecentUserText } from '../src/textguard.js';

const greeting =
  '你好，欢迎参加今天的模拟面试，不用紧张。我们先从自我介绍开始吧，一分钟左右就可以。';

const cases = [
  {
    name: '完整开场白回声',
    user: greeting,
    ref: greeting,
    expect: true,
  },
  {
    name: '去标点且带少量错字的延迟回声',
    user: '你好欢迎参加今天的模拟面试不用紧张我们先从自我介绍开始吧',
    ref: greeting,
    expect: true,
  },
  {
    name: '候选人真实项目回答',
    user: '我第一段在腾讯游戏做活动运营，负责数据驱动的活动增长，中秋定制月饼和猜灯谜活动曝光超过四千万。',
    ref: greeting,
    expect: false,
  },
  {
    name: '短句应答不应误杀',
    user: '好的',
    ref: greeting,
    expect: false,
  },
  {
    name: '候选人确认问题（含“自我介绍”关键词）不应误杀',
    user: '你是说让我先做一个自我介绍吗',
    ref: greeting,
    expect: false,
  },
  {
    name: '短半句回声“我们开始吧”应拦截',
    user: '我们开始吧',
    ref: '我们开始吧。先做个自我介绍，一分钟以内，直接说重点。',
    expect: true,
  },
  {
    name: '候选人话尾混入面试官原话片段应拦截',
    user: '秘书管你好，我叫苏陈重说一遍重点。',
    ref: '没听清，重说一遍重点。',
    expect: true,
  },
  {
    name: '候选人正常回答包含少量重叠词不误杀',
    user: '我先做一个简短的自我介绍，在校期间我主要负责社团活动策划。',
    ref: greeting,
    expect: false,
  },
];

let failed = 0;
for (const c of cases) {
  const got = isLikelyEcho(c.user, c.ref);
  const ok = got === c.expect;
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} | expect=${c.expect} got=${got} | ${c.name}`);
}

const joined = joinSpokenText('我先做个自我介绍', '我叫苏如晨');
const joinOk = joined === '我先做个自我介绍，我叫苏如晨';
if (!joinOk) failed += 1;
console.log(`${joinOk ? 'PASS' : 'FAIL'} | 分句拼接：${joined}`);

// 实测截图案例：开场白回声前缀剥离 + 重启重复前缀去重
const stressGreeting = '面试现在开始。请用一分钟做个自我介绍，直接说重点。';
const bubble1Raw =
  '你也是现在开始请用一分钟做个自我介绍直接说重点嗯面试官你好我叫苏晨本科就读于华南师范大学传播学专业然后目前在香港科技大学读硕士那我想用我的三段实习';
const stripped = stripEchoPrefix(bubble1Raw, [stressGreeting]);
const stripOk = stripped.includes('面试官你好我叫苏晨') && !stripped.includes('一分钟') && !stripped.includes('自我介绍直接说重点');
if (!stripOk) failed += 1;
console.log(`${stripOk ? 'PASS' : 'FAIL'} | 开场白混入前缀已剥离：${stripped}`);

const bubble2Raw =
  '你也是现在开始请用一分钟做个自我介绍直接说重点嗯面试官你好我叫苏晨本科就读于华南师范大学传播学专业然后目前在香港科技大学读硕士那我想用我的三段实习经历来说明我和这个岗位的匹配度';
const deduped = dedupeRecentUserText(bubble2Raw, [{ text: bubble1Raw, at: Date.now() - 3000 }]);
const dedupeOk = deduped === '经历来说明我和这个岗位的匹配度';
if (!dedupeOk) failed += 1;
console.log(`${dedupeOk ? 'PASS' : 'FAIL'} | 重复识别前缀去重只留后缀：${deduped}`);

const exactDup = dedupeRecentUserText(bubble1Raw, [{ text: bubble1Raw, at: Date.now() - 2000 }]);
const exactOk = exactDup === '';
if (!exactOk) failed += 1;
console.log(`${exactOk ? 'PASS' : 'FAIL'} | 完全重复识别整条丢弃`);

// 实测变体：开头变“个人你好”，结尾截短，但主体完全相同 → 应当拦截
const prevSent = '嗯面试官你好我叫苏晨目前就读于湖南师范大学';
const variantDup = dedupeRecentUserText(
  '个人你好我叫苏晨目前就读于湖南师范大学',
  [{ text: prevSent, at: Date.now() - 2500 }],
);
const variantOk = variantDup === '';
if (!variantOk) failed += 1;
console.log(`${variantOk ? 'PASS' : 'FAIL'} | 模糊变体重复已拦截（实际返回：“${variantDup}”）`);

if (failed > 0) {
  console.error(`\n${failed} 个用例失败`);
  process.exit(1);
}
console.log('\n全部通过');
