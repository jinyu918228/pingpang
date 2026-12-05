const api = require('../../api');
const theme = require('../../theme');
const { friendlyDivShort } = require('../../utils');

Page({
  data: {
    largeFont: false,
    rankMode: 'qr',
    rankTrack: 'all',
    trackOptions: [
      { key: 'all', label: '全部' },
      { key: '精英公开组 Open', label: '公开组' },
      { key: '高手组 U1900', label: '高手组' },
      { key: '进阶组 U1600', label: '进阶组' },
      { key: '新秀组 U1300', label: '新秀组' },
    ],
    ranksQr: [],
    ranksQp: [],
    ownSummary: null,
    meId: null,
    loading: true,
    loaded: false,
    loadError: '',
  },

  onShow() {
    theme.apply(this);
    this.refresh();
  },

  async onPullDownRefresh() {
    try { await this.refresh(); } finally { wx.stopPullDownRefresh(); }
  },

  switchMode(e) {
    this.setData({ rankMode: e.currentTarget.dataset.mode }, () => this.updateOwnSummary());
  },

  switchTrack(e) {
    const rankTrack = e.currentTarget.dataset.track;
    if (rankTrack === this.data.rankTrack) return;
    this.setData({ rankTrack, loaded: false, loadError: '', ownSummary: null }, () => this.refresh());
  },

  updateOwnSummary() {
    const { meId, rankMode, ranksQr, ranksQp } = this.data;
    if (!meId) {
      this.setData({ ownSummary: null });
      return;
    }
    const list = rankMode === 'qr' ? ranksQr : ranksQp;
    const hit = list.find(item => item.id === meId);
    if (!hit) {
      this.setData({ ownSummary: null });
      return;
    }
    this.setData({
      ownSummary: {
        left: '我的排名：第 ' + hit.rank + ' 名 · ' + hit.nickname,
        right: (rankMode === 'qr' ? hit.rating + ' 分' : hit.seasonQp + ' 赛季分'),
      },
    });
  },

  async refresh() {
    const revision = (this.revision = (this.revision || 0) + 1);
    this.setData({ loading: true });
    try {
      const rankPath = 'rankings?track=' + encodeURIComponent(this.data.rankTrack);
      const [meRes, rankRes] = await Promise.allSettled([api('me'), api(rankPath)]);
      if (revision !== this.revision) return;
      if (rankRes.status === 'rejected') throw rankRes.reason;

      const me = meRes.status === 'fulfilled' ? meRes.value : null;
      const meId = me ? me.id : null;
      const raw = rankRes.value || { qr: [], qp: [] };

      const ranksQr = (raw.qr || []).map(p => {
        const isMine = Boolean(meId && p.id === meId);
        const club = p.club_name || '自由球友';
        return {
          ...p,
          isMine,
          displayName: isMine ? p.nickname + '（我）' : p.nickname,
          metaLine: club + ' · ' + p.wins + '胜 ' + (p.played - p.wins) + '负',
        };
      });

      const ranksQp = (raw.qp || []).map(p => {
        const isMine = Boolean(meId && p.id === meId);
        const club = p.club_name || '自由球友';
        const trackName = friendlyDivShort[p.track] || p.track;
        return {
          ...p,
          isMine,
          displayName: isMine ? p.nickname + '（我）' : p.nickname,
          metaLine: trackName + ' · ' + club + ' · 计入 ' + p.eventsCounted + ' 站',
        };
      });

      this.setData({ meId, ranksQr, ranksQp, loaded: true, loadError: '' }, () => this.updateOwnSummary());
    } catch (err) {
      if (revision === this.revision) this.setData({ loadError: err.message });
    } finally {
      if (revision === this.revision) this.setData({ loading: false });
    }
  },
});
