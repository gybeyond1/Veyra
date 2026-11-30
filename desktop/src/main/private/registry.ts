import { cloudfront } from './cloudfront';
import { dsd } from './dsd';
import { huangguoai } from './huangguoai';
import { huangju } from './huangju';
import { jinguoduanju } from './jinguoduanju';
import type { SiteProvider } from './sites';

/**
 * 本机能独立解析的私密源。
 *
 * 顺序与 PRIVATE_SITES 一致；这里只有「能不能端侧解析」的判断依据（id），
 * 上层拿 id 查一下就知道该走哪条路。
 */
const PROVIDERS: SiteProvider[] = [huangju, jinguoduanju, cloudfront, huangguoai, dsd];

const BY_ID = new Map(PROVIDERS.map((item) => [item.id, item]));

export function providerOf(site: string): SiteProvider | null {
  return BY_ID.get(String(site || '')) || null;
}

export function providers(): SiteProvider[] {
  return PROVIDERS;
}
