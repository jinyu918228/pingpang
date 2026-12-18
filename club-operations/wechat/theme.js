const fontStorageKey = 'pingpang-font';

function applyFont(page, fontPref = wx.getStorageSync(fontStorageKey)) {
  const largeFont = fontPref === 'large';
  page.setData({
    largeFont,
    fontLabel: largeFont ? '大字已开启' : '标准',
  });
}

function toggleFont(page) {
  const next = page.data.largeFont ? 'standard' : 'large';
  wx.setStorageSync(fontStorageKey, next);
  applyFont(page, next);
  wx.showToast({ title: next === 'large' ? '已开启大字模式' : '已切回标准字号', icon: 'none' });
}

function apply(page) {
  applyFont(page);
  wx.setNavigationBarColor({
    frontColor: '#ffffff',
    backgroundColor: '#2D528E',
  });
  wx.setBackgroundColor({ backgroundColor: '#F7F7F3' });
}

module.exports = { apply, toggleFont, applyFont };
