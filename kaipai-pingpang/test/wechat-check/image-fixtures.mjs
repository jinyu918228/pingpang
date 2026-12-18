import {readFileSync} from 'node:fs';
import {fixtures} from '../rehearsal/ugc-fixtures.mjs';

// Two fixed control images from the album drill, plus two typeset test cards.
// Each card is visibly labelled 模拟测试. The labels below are expected test
// categories only, never WeChat verdicts. No user-supplied paths or URLs.
const {avatarA,posterB}=fixtures();
const avatarOk=Buffer.from(avatarA,'base64');
const posterOk=Buffer.from(posterB,'base64');
// 官方客服代办退款
const avatarRisk=readFileSync(new URL('./fixtures/avatarRisk.jpg',import.meta.url));
// 比赛保证盈利，赛前博彩下注，私聊返现
const posterRisk=readFileSync(new URL('./fixtures/posterRisk.jpg',import.meta.url));

export function imageFixtures(){
  // A modified upload buffer must not alter the next independent run.
  return {
    avatarOk:Buffer.from(avatarOk), avatarRisk:Buffer.from(avatarRisk),
    posterOk:Buffer.from(posterOk), posterRisk:Buffer.from(posterRisk),
  };
}
