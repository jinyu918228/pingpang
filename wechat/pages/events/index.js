const api = require('../../api');
const theme = require('../../theme');
const { eventPromotion } = require('../../config');
const {
  labels,
  friendlyTierMap,
  friendlyDivShort,
  decorateMatch,
  field,
  select,
  schedule,
  instant,
} = require('../../utils');

Page({
  data: {
    eventPromotion,
    largeFont: false,
    seasonName: '2026 春夏赛季',
    me: null,
    filters: [
      { key: 'all', label: '全部' },
      { key: 'weekly', label: '周赛' },
      { key: 'monthly', label: '月赛' },
      { key: 'team', label: '团体赛' },
    ],
    filter: 'all',
    events: [],
    visibleEvents: [],
    history: [],
    matches: [],
    clubs: [],
    labels,
    expandedEvent: null,
    showHistory: false,
    editor: null,
    busy: false,
    loading: true,
    loaded: false,
    loadError: '',
    error: '',
    fieldError: null,
    waiverAgreed: false,
  },

  onLoad() {
    this.onKeyboardHeight = ({ height }) => {
      this.keyboardHeight = height;
      if (!height && this.errorScroll) this.scrollToFormError();
    };
    wx.onKeyboardHeightChange && wx.onKeyboardHeightChange(this.onKeyboardHeight);
  },

  onShow() {
    theme.apply(this);
    this.refresh();
  },

  onUnload() {
    wx.offKeyboardHeightChange && wx.offKeyboardHeightChange(this.onKeyboardHeight);
  },

  async onPullDownRefresh() {
    try { await this.refresh(); } finally { wx.stopPullDownRefresh(); }
  },

  goProfile() {
    wx.switchTab({ url: '/pages/profile/index' });
  },

  goAuth() {
    wx.navigateTo({ url: '/pages/auth/index' });
  },

  switchFilter(e) {
    const filter = e.currentTarget.dataset.filter;
    this.setData({ filter }, () => this.applyFilter());
  },

  applyFilter() {
    const { filter, events } = this.data;
    const visibleEvents = events.filter(ev => {
      if (filter === 'all') return true;
      if (filter === 'weekly') return ev.tier === 'T1' || ev.tier === 'T0';
      if (filter === 'monthly') return ev.tier === 'T2' || ev.tier === 'T3';
      if (filter === 'team') return ev.format === 'team';
      return true;
    });
    this.setData({ visibleEvents });
  },

  toggleHistory() {
    this.setData({ showHistory: !this.data.showHistory });
  },

  togglePairings(e) {
    const { id } = e.currentTarget.dataset;
    this.setData({ expandedEvent: this.data.expandedEvent === id ? null : id });
  },


  toggleWaiver() {
    this.setData({ waiverAgreed: !this.data.waiverAgreed, error: '' });
  },

  revealFormError(selector) {
    if (!this.data.editor) return;
    this.errorScroll = selector;
    if (this.keyboardHeight > 0) wx.hideKeyboard({ fail: () => this.scrollToFormError() });
    else this.scrollToFormError();
  },

  scrollToFormError() {
    const selector = this.errorScroll;
    this.errorScroll = null;
    if (!this.data.editor || !selector) return;
    wx.pageScrollTo({ selector, offsetTop: -16, duration: 200 });
  },

  async refresh() {
    const revision = (this.revision = (this.revision || 0) + 1);
    this.setData({ loading: true });
    try {
      const [meRes, eventsRes, matchesRes, clubsRes, metaRes] = await Promise.allSettled([
        api('me'),
        api('events'),
        api('matches'),
        api('clubs'),
        this.loaded ? Promise.resolve(null) : api('meta'),
      ]);
      if (revision !== this.revision) return;
      if (eventsRes.status === 'rejected') throw eventsRes.reason;

      const meRaw = meRes.status === 'fulfilled' ? meRes.value : null;
      const canPublish = Boolean(meRaw && (meRaw.isPlatformAdmin || meRaw.role === 'club_admin' || meRaw.role === 'city_partner'));
      const me = meRaw ? { ...meRaw, canPublish, levelShort: meRaw.level || '选手' } : null;

      const eventsRaw = eventsRes.value || [];
      const matchesRaw = matchesRes.status === 'fulfilled' && matchesRes.value ? matchesRes.value : [];
      const clubs = clubsRes.status === 'fulfilled' && clubsRes.value ? clubsRes.value : this.data.clubs;
      const meta = metaRes.status === 'fulfilled' && metaRes.value ? metaRes.value : null;
      const seasonName = meta && meta.season ? meta.season.name : this.data.seasonName;

      const matches = matchesRaw.map(m => decorateMatch(m, me));
      const byEvent = new Map();
      for (const m of matches) {
        if (m.event_id == null) continue;
        const k = String(m.event_id);
        if (!byEvent.has(k)) byEvent.set(k, []);
        byEvent.get(k).push(m);
      }

      const now = Date.now();
      const cards = eventsRaw.map(ev => {
        const elapsed = Date.parse(ev.starts_at) < now;
        const closed = Date.parse(ev.deadline) <= now;
        const full = ev.enrolled >= ev.capacity;
        const pairings = byEvent.get(String(ev.id)) || [];
        const canManage = Boolean(
          me && (me.isPlatformAdmin || me.role === 'city_partner' || (me.role === 'club_admin' && me.club_id === ev.club_id))
        );
        const needWaiver = !ev.tierMeta || ev.tierMeta.requireWaiver !== false;
        const unit = ev.format === 'team' ? '人/队' : '人';
        const remaining = ev.capacity - ev.enrolled;

        let action = '';
        if (!closed) {
          if (ev.joined) action = 'leave';
          else if (!full) {
            if (me && me.review_status !== 'approved') action = 'reviewStatus';
            else if (ev.eligible !== false) action = 'join';
          }
        }

        let statusText = '可报名';
        let tagClass = 'blue';
        if (elapsed) {
          statusText = '已开赛';
          tagClass = '';
        } else if (closed) {
          statusText = ev.joined ? '已报名' : '已截止';
          tagClass = ev.joined ? 'green' : '';
        } else if (ev.joined) {
          statusText = '已报名';
          tagClass = 'green';
        } else if (full) {
          statusText = '名额已满';
          tagClass = 'amber';
        }

        const reviewBtnText = me && me.review_status === 'pending' ? '审核中' : '去完善资料';
        const divShort = friendlyDivShort[ev.division] || ev.division;
        const tierShort = friendlyTierMap[ev.tier] || ev.tier;
        const groupText = ev.team_rating_cap ? '团队上限 ' + ev.team_rating_cap + ' 分' : divShort;
        const feeText = '¥' + ev.fee_yuan;
        const quotaAmber = !closed && !ev.joined && remaining > 0 && remaining <= 4;
        const quotaText = '已报 ' + ev.enrolled + '/' + ev.capacity + ' ' + unit + (quotaAmber ? ' · 余' + remaining + '位' : '');

        return {
          ...ev,
          when: decorateMatch({ starts_at: ev.starts_at, a: 0, b: 0 }, null).when,
          elapsed,
          closed,
          full,
          needWaiver,
          pairings,
          canManage,
          action,
          reviewBtnText,
          statusText,
          tagClass,
          groupFeeText: tierShort + ' · ' + groupText + ' · ' + feeText,
          quotaText,
          quotaAmber,
          hasExtra: Boolean(pairings.length || (canManage && closed)),
          eligibilityNote:
            !closed && !ev.joined && me && me.review_status === 'approved' && ev.eligible === false
              ? ev.ineligibleReason || '当前核定分不符合该组别'
              : '',
        };
      });

      const events = cards.filter(c => !c.elapsed);
      const history = cards.filter(c => c.elapsed);
      this.setData({ me, seasonName, events, history, matches, clubs, loaded: true, loadError: '' }, () => this.applyFilter());
    } catch (err) {
      if (revision === this.revision) this.setData({ loadError: err.message });
    } finally {
      if (revision === this.revision) this.setData({ loading: false });
    }
  },

  cancel() {
    this.setData({ editor: null, error: '', fieldError: null });
  },

  change(e) {
    this.setData({ ['editor.fields[' + e.currentTarget.dataset.index + '].value']: e.detail.value, fieldError: null });
  },

  pick(e) {
    const i = e.currentTarget.dataset.index;
    const opt = this.data.editor.fields[i].options[e.detail.value];
    this.setData({
      ['editor.fields[' + i + '].value']: opt.id,
      ['editor.fields[' + i + '].display']: opt.nickname,
      fieldError: null,
    });
  },

  changeScore(e) {
    const { game, side } = e.currentTarget.dataset;
    this.setData({ ['editor.games[' + game + '].scores[' + side + ']']: e.detail.value, fieldError: null });
  },

  async act(e) {
    if (this.data.busy) return;
    const { action, id } = e.currentTarget.dataset;
    const { me, matches, clubs } = this.data;
    if (!me) {
      this.goAuth();
      return;
    }

    if (action === 'reviewStatus') {
      if (me.review_status === 'pending') wx.switchTab({ url: '/pages/profile/index' });
      else wx.navigateTo({ url: '/pages/auth/index' });
      return;
    }

    if (action === 'autoPair') {
      this.setData({ busy: true, error: '' });
      try {
        await api('events/' + id + '/auto-pair', {});
        await this.refresh();
        wx.showToast({ title: '已生成对阵', icon: 'none' });
      } catch (err) {
        this.setData({ error: err.message });
      } finally {
        this.setData({ busy: false });
      }
      return;
    }

    const event = [...this.data.events, ...this.data.history].find(item => String(item.id) === String(id)) || null;
    const match = matches.find(m => String(m.id) === String(id)) || null;

    let fields = [];
    let path = action;
    let summary = [];
    let games = null;

    this.setData({ busy: true, error: '', fieldError: null, waiverAgreed: false });
    try {
      if (action === 'publish') {
        const meta = await api('meta');
        const tierOpts = meta.eventTiers.map(t => ({ id: t.code, nickname: friendlyTierMap[t.code] || t.label }));
        const divOpts = meta.divisions.map(d => ({ id: d.name, nickname: d.friendlyName || d.name }));
        const clubOpts = clubs.map(c => ({ id: c.id, nickname: c.name }));
        const start = Date.now() + 86400000;
        path = 'events';
        fields = [
          field('title', '比赛名称'),
          { ...select('club_id', '主办俱乐部', clubOpts), value: me.club_id || (clubOpts[0] && clubOpts[0].id) || '', display: me.club_name || (clubOpts[0] && clubOpts[0].nickname) || '' },
          { ...select('tier', '比赛规格', tierOpts), value: 'T1', display: friendlyTierMap.T1 },
          { ...select('division', '参赛分组', divOpts), value: divOpts[0].id, display: divOpts[0].nickname },
          field('venue', '比赛地点', 'text', '广盛家具城球馆'),
          field('city', '城市', 'text', me.city || '徐州市'),
          ...schedule('start', '开赛', start),
          ...schedule('end', '截止', start - 3600000),
          field('capacity', '人数上限', 'number', '16'),
          field('fee_yuan', '赛务费（元）', 'number', '30'),
        ];
      } else if (action === 'pair') {
        const people = await api('events/' + id + '/roster');
        if (people.length < 2) throw new Error('至少需要两位已报名球友');
        path = 'events/' + id + '/pair';
        fields = [select('a', '选手一', people), select('b', '选手二', people)];
      } else if (action === 'awardQp') {
        const people = await api('events/' + id + '/roster');
        if (!people.length) throw new Error('本场暂无已报名球友');
        const plOpts = [
          { id: 'champion', nickname: '冠军' },
          { id: 'runner_up', nickname: '亚军' },
          { id: 'semifinal', nickname: '四强' },
          { id: 'quarterfinal', nickname: '八强' },
          { id: 'participant', nickname: '完赛参与' },
        ];
        path = 'events/' + id + '/award-qp';
        fields = [select('player_id', '获奖球友', people), { ...select('placement', '获得名次', plOpts), value: 'champion', display: '冠军' }];
      } else if (action === 'join' || action === 'leave') {
        path = 'events/' + id + '/' + action;
        if (action === 'join' && event) {
          summary = [
            '报名核定分：' + (event.entryRating || me.entryRating) + ' 分',
            '赛务费 ¥' + event.fee_yuan,
          ];
        } else {
          summary = ['确定退出本场报名吗？'];
        }
      } else if (match) {
        path = 'matches/' + id + '/' + action;
        summary = [match.a_name + ' 对阵 ' + match.b_name];
        if (match.score) summary.push((action === 'correct' ? '原比分：' : '比分：') + match.score);
        if (action === 'report' || action === 'correct') {
          const totalGames = match.best_of === 5 ? 5 : 3;
          games = Array.from({ length: totalGames }, (_, i) => ({
            number: i + 1,
            scores: ((match.games && match.games[i]) || ['', '']).map(String),
          }));
        }
        if (action === 'correct') fields.push(field('reason', '更正原因（必填）'));
      }

      this.setData({
        editor: {
          title: labels[action] || action,
          path,
          action,
          needWaiver: event ? event.needWaiver : true,
          fields,
          summary,
          games,
          matchNames: games ? [match.a_name, match.b_name] : null,
          event,
        },
      });
      wx.pageScrollTo({ scrollTop: 0, duration: 0 });
    } catch (err) {
      this.setData({ error: err.message });
    } finally {
      this.setData({ busy: false });
    }
  },

  async submit() {
    if (this.data.busy || !this.data.editor) return;
    this.errorScroll = null;
    const { path, action, needWaiver, fields, games } = this.data.editor;
    this.setData({ busy: true, error: '', fieldError: null });
    try {
      const data = {};
      for (const [index, f] of fields.entries()) {
        const value = String(f.value === undefined || f.value === null ? '' : f.value).trim();
        if (!value && !f.optional) {
          const msg = f.options ? '请选择' + f.label : '请填写' + f.label;
          this.setData({ fieldError: { index, message: msg } }, () => this.revealFormError('#field-' + index));
          return;
        }
        if (value) data[f.key] = typeof f.value === 'string' ? value : f.value;
      }

      if (data.startDay) data.starts_at = instant(data, 'start');
      if (data.endDay) data.deadline = instant(data, 'end');

      if (action === 'join' && needWaiver) {
        if (!this.data.waiverAgreed) {
          throw new Error('请先确认健康安全声明');
        }
        data.waiver_agreed = true;
      }

      if (games) {
        const minReq = games.length === 5 ? 3 : 2;
        data.games = games
          .map(g => g.scores)
          .filter(([a, b], i) => i < minReq || a !== '' || b !== '')
          .map(([a, b], i) => {
            if (!/^\d+$/.test(a) || !/^\d+$/.test(b)) throw new Error('请把第 ' + (i + 1) + ' 局双方比分填完整');
            return [Number(a), Number(b)];
          });
      }

      if (this.keyboardHeight > 0) wx.hideKeyboard();
      await api(path, data);
      this.setData({ editor: null });
      await this.refresh();
      wx.showToast({ title: action === 'join' ? '报名成功' : '已保存', icon: 'none' });
    } catch (err) {
      this.setData({ error: err.message }, () => this.revealFormError('#editor-error'));
    } finally {
      this.setData({ busy: false });
    }
  },
});
