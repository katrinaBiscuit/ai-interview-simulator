/**
 * 岗位 JD 动态 Prompt 自检：node scripts/check-prompt.mjs
 */
import { buildSystemPrompt, INTERVIEW_STYLES, getGreetingForStyle } from '../server/prompt.js';

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${detail ? ` | ${detail}` : ''}`);
  if (!ok) failures += 1;
}

const fallback = buildSystemPrompt();
check('默认 Prompt 包含面试官角色', fallback.includes('面试官'));
check('未提供 JD 时给出通用方向', fallback.includes('通用'));

const jd = buildSystemPrompt({
  jobTitle: '社群运营',
  jobDescription: '负责私域社群增长、活动策划与转化数据复盘，要求熟悉用户分层。',
});
check('JD 模式包含岗位名称', jd.includes('社群运营'));
check('JD 模式包含 JD 原文要点', jd.includes('私域社群增长') && jd.includes('用户分层'));
check('默认是盲面模式（不预设简历经历）', jd.includes('没有提前看过候选人的简历'));
check('盲面模式不注入旧的通用背景段落', !jd.includes('候选人面向市场营销'));
check('仍保留“不得替候选人作答”约束', jd.includes('不要以候选人的口吻'));

const withProfile = buildSystemPrompt({
  jobTitle: '活动运营',
  candidateProfile: '曾负责中秋线上活动，曝光超过四千万。',
});
check('简历模式可注入候选人要点', withProfile.includes('中秋线上活动'));

const truncated = buildSystemPrompt({ jobDescription: 'x'.repeat(20000) });
check('超长 JD 被截断到 10000 字以内', truncated.length < 12000, `${truncated.length} chars`);

const stress = buildSystemPrompt({ interviewStyle: 'stress' });
check('压力面包含质疑与对事不对人约束', stress.includes('压力面试') && stress.includes('对事不对人') && stress.includes('质疑'));
check('压力面开场白不同于常规', getGreetingForStyle('stress') !== getGreetingForStyle('standard'));

const friendly = buildSystemPrompt({ interviewStyle: 'friendly' });
check('亲和初面包含动机与鼓励引导', friendly.includes('HR 初面') && friendly.includes('求职动机'));

const deepdive = buildSystemPrompt({ interviewStyle: 'deepdive' });
check('深挖面包含方案取舍与方法论追问', deepdive.includes('专业深挖面') && deepdive.includes('方案 A'));

const badStyle = buildSystemPrompt({ interviewStyle: 'unknown-style' });
check('未知风格回退到常规专业面', badStyle.includes('常规专业面'));
for (const [key, item] of Object.entries(INTERVIEW_STYLES)) {
  const p = buildSystemPrompt({ interviewStyle: key });
  check(`风格 ${key} 保留盲面与不替答底线`, p.includes('没有提前看过候选人的简历') && p.includes('不要以候选人的口吻'));
}

if (failures > 0) {
  console.error(`\n${failures} 个用例失败`);
  process.exit(1);
}
console.log('\n全部通过');
