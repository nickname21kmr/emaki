import { describe, expect, it } from 'vitest';
import { leaveTo } from './PluginViewPage';

describe('App 里打开插件的网站以后，插件的这一页退到哪（2026-12-03）', () => {
  it('在 Emaki 里点进来的（有上一页）：退一步，从网站回来还在原来那一页；直接打开的这个地址：去首页', () => {
    expect(leaveTo({ usr: null, key: 'k', idx: 3 })).toBe(-1);
    expect(leaveTo({ usr: null, key: 'default', idx: 0 })).toBe('/');
    expect(leaveTo(null)).toBe('/');
    expect(leaveTo({ idx: '2' })).toBe('/');
  });
});
