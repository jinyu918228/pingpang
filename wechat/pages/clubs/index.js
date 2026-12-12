const api = require('../../api');
const theme = require('../../theme');
const { orgTypes, field, select } = require('../../utils');

const starWords = ['', '一星', '二星', '三星', '四星', '五星'];

Page({
  data: {
    largeFont: false,
    filters: [
      { key: 'all', label: '全部' },
      { key: 'venue', label: '认证球馆' },
      { key: 'club', label: '民间球队' },
    ],
    filter: 'all',
    clubs: [],
    visibleClubs: [],
    canCreate: false,
    canBind: false,
    meCity: '徐州市',
    creating: false,
    fields: [],
    busy: false,
    loading: true,
    loaded: false,
    loadError: '',
    error: '',
  },

  onShow() {
    theme.apply(this);
    this.refresh();
  },

  async onPullDownRefresh() {
    try { await this.refresh(); } finally { wx.stopPullDownRefresh(); }
  },

  switchFilter(e) {
    const filter = e.currentTarget.dataset.filter;
    this.setData({ filter }, () => this.applyFilter());
  },

  applyFilter() {
    const { filter, clubs } = this.data;
    const visibleClubs = clubs.filter(c => {
      if (filter === 'all') return true;
      if (filter === 'venue') return c.org_type === 'venue';
      return c.org_type !== 'venue';
    });
    this.setData({ visibleClubs });
  },

  async refresh() {
    const revision = (this.revision = (this.revision || 0) + 1);
    this.setData({ loading: true });
    try {
      const [meRes, clubsRes] = await Promise.allSettled([api('me'), api('clubs')]);
      if (revision !== this.revision) return;
      if (clubsRes.status === 'rejected') throw clubsRes.reason;

      const me = meRes.status === 'fulfilled' ? meRes.value : null;
      const canCreate = Boolean(me && (me.review_status === 'approved' || me.isPlatformAdmin));
      const clubs = (clubsRes.value || []).map(c => {
        const orgLabel = orgTypes[c.org_type] || '俱乐部';
        const isMine = Boolean(me && me.club_id === c.id);
        const starTitle = (starWords[c.starLevel || 1] || '一星') + (c.org_type === 'venue' ? '球馆' : '球队');
        const parts = [orgLabel, c.city];
        if (c.table_count) parts.push(c.table_count + ' 张球台');
        parts.push('队员 ' + c.memberCount + ' 人');
        return {
          ...c,
          isMine,
          metaLine: parts.join(' · '),
          noteLine: isMine ? starTitle + ' · 换队需满 90 天' : starTitle,
        };
      });

      this.setData(
        {
          clubs,
          canCreate,
          canBind: Boolean(me && me.review_status === 'approved'),
          meCity: (me && me.city) || '徐州市',
          loaded: true,
          loadError: '',
        },
        () => this.applyFilter()
      );
    } catch (err) {
      if (revision === this.revision) this.setData({ loadError: err.message });
    } finally {
      if (revision === this.revision) this.setData({ loading: false });
    }
  },

  async bindClub(e) {
    if (this.data.busy) return;
    const { id, name } = e.currentTarget.dataset;
    const modal = await wx.showModal({
      title: '申请加入俱乐部',
      content: '申请加入「' + name + '」。审核通过后设为主战，满 90 天方可换队。在「我的」查看进度。',
    });
    if (!modal.confirm) return;
    this.setData({ busy: true });
    try {
      await api('me/club', { club_id: Number(id) });
      await this.refresh();
      wx.showToast({ title: '已提交入会申请', icon: 'none' });
    } catch (err) {
      wx.showToast({ title: err.message, icon: 'none' });
    } finally {
      this.setData({ busy: false });
    }
  },

  openCreate() {
    const orgOpts = [
      { id: 'venue', nickname: '认证球馆（有球台场地）' },
      { id: 'club', nickname: '民间球队/单位协会' },
      { id: 'partner', nickname: '城市合作方' },
    ];
    this.setData({
      creating: true,
      error: '',
      fields: [
        field('name', '俱乐部 / 球馆名称'),
        { ...select('org_type', '类型', orgOpts), value: 'club', display: '民间球队/单位协会' },
        field('city', '所在城市', 'text', this.data.meCity),
        field('district', '区 / 县', 'text', '睢宁县'),
        field('table_count', '球台数量（非球馆填 0）', 'number', '0'),
      ],
    });
  },

  cancelCreate() {
    this.setData({ creating: false, error: '' });
  },

  change(e) {
    this.setData({ ['fields[' + e.currentTarget.dataset.index + '].value']: e.detail.value, error: '' });
  },

  pick(e) {
    const i = e.currentTarget.dataset.index;
    const opt = this.data.fields[i].options[e.detail.value];
    this.setData({
      ['fields[' + i + '].value']: opt.id,
      ['fields[' + i + '].display']: opt.nickname,
      error: '',
    });
  },

  async submitCreate() {
    if (this.data.busy) return;
    const data = {};
    for (const f of this.data.fields) {
      const val = String(f.value === undefined || f.value === null ? '' : f.value).trim();
      if (!val && f.key !== 'district' && f.key !== 'table_count') {
        return this.setData({ error: '请填写' + f.label });
      }
      if (val) data[f.key] = f.value;
    }
    this.setData({ busy: true, error: '' });
    try {
      await api('clubs', data);
      this.setData({ creating: false });
      await this.refresh();
      wx.showToast({ title: '入驻申请已提交', icon: 'none' });
    } catch (err) {
      this.setData({ error: err.message });
    } finally {
      this.setData({ busy: false });
    }
  },
});
