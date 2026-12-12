const api = require('../../api');
const theme = require('../../theme');
const { labels, orgTypes, scoreEditor, readScores, reviewLabels, friendlyConf, decorateMatch, field } = require('../../utils');

Page({
  data: {
    largeFont: false,
    fontLabel: '标准',
    me: null,
    records: [],
    section: '', requests: [], inbox: [], outbox: [], scoreTasks: [],
    managedClubs: [], selectedClub: null, members: [], taskError: '', todoCount: 0,
    reviews: [],
    editor: null,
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

  toggleFont() {
    theme.toggleFont(this);
  },

  goAuth() {
    wx.navigateTo({ url: '/pages/auth/index' });
  },

  async wechatLogin() {
    if (this.data.busy) return;
    this.setData({ busy: true });
    try {
      const res = await api.wechatLogin();
      if (res && res.needsProfile) {
        wx.navigateTo({ url: '/pages/auth/index' });
        return;
      }
      await this.refresh();
      wx.showToast({ title: '微信登录成功', icon: 'none' });
    } catch (err) {
      wx.showToast({ title: err.message, icon: 'none' });
    } finally {
      this.setData({ busy: false });
    }
  },

  handleReviewTap() {
    const { me } = this.data;
    if (!me) return;
    if (me.needProfileAction) this.goAuth();
  },

  copyBattleCard() {
    const { me } = this.data;
    if (!me) return;
    const text = `【球台战绩】${me.nickname}｜水平分 ${me.rating}分（${me.level}·${friendlyConf(me.confidence)}）｜赛季分 ${me.seasonQp}｜${me.wins}胜${me.losses}负（胜率${me.winRateText}）｜${me.clubDisplay}`;
    wx.setClipboardData({
      data: text,
      success() {
        wx.showToast({ title: '已复制战绩，去微信群粘贴即可', icon: 'none' });
      },
    });
  },

  async logout() {
    const modal = await wx.showModal({ title: '退出登录', content: '确认退出当前账号吗？' });
    if (!modal.confirm) return;
    await api('logout', {});
    this.setData({ me: null, records: [], reviews: [] });
    await this.refresh();
    wx.showToast({ title: '已退出', icon: 'none' });
  },

  openProfileEditor() {
    const { me } = this.data;
    if (!me) return;
    this.setData({
      error: '',
      editor: {
        title: '修改昵称与城市',
        path: 'profile',
        summary: [],
        fields: [
          field('nickname', '球场昵称', 'text', me.nickname || ''),
          field('city', '所在城市', 'text', me.city || '徐州市'),
        ],
      },
    });
  },

  toggleSection(e) {
    const key = e.currentTarget.dataset.key;
    this.setData({ section: this.data.section === key ? '' : key });
  },

  openTask(editor) {
    this.setData({ editor, error: '' });
    wx.pageScrollTo({ scrollTop: 0, duration: 0 });
  },

  decideRequest(e) {
    const { id, action } = e.currentTarget.dataset;
    const item = this.data.requests.find(r => r.id === Number(id));
    if (!item) return;
    this.openTask({
      title: { approve: '确认通过', reject: '退回申请', cancel: '撤回申请' }[action],
      path: 'club-requests/' + id + '/' + action,
      summary: [item.title, item.applicant, item.detail].filter(Boolean),
      fields: action === 'reject' ? [field('reason', '退回原因')] : [],
    });
  },

  async chooseClub(e) {
    const club = this.data.managedClubs[Number(e.detail.value)];
    if (!club || this.data.busy) return;
    this.setData({ busy: true, selectedClub: null, members: [] });
    try {
      const res = await api('clubs/' + club.id + '/members');
      this.setData({ selectedClub: club, members: res.members, canRevoke: res.canRevoke });
    } catch (err) {
      wx.showToast({ title: err.message, icon: 'none' });
    } finally {
      this.setData({ busy: false });
    }
  },

  editAdmin(e) {
    const { id, action } = e.currentTarget.dataset;
    const club = this.data.selectedClub;
    const player = this.data.members.find(m => m.id === Number(id));
    if (!club || !player) return;
    this.openTask({
      title: action === 'grant' ? '设为管理员' : '撤销管理员',
      path: 'clubs/' + club.id + '/admins/' + id + '/' + action,
      summary: [club.name, player.nickname + ' · 编号 ' + player.id,
        action === 'grant' ? '可审核入会、增设管理员、发布比赛、排赛和计分。' : '撤销本俱乐部管理权，保留成员身份。'],
      fields: [],
    });
  },

  editScore(e) {
    const m = this.data.scoreTasks.find(x => x.id === Number(e.currentTarget.dataset.id));
    if (!m) return;
    this.openTask(scoreEditor(m, m.actions[0]));
  },

  changeScore(e) {
    const { game, side } = e.currentTarget.dataset;
    this.setData({ ['editor.games[' + game + '].scores[' + side + ']']: e.detail.value, error: '' });
  },

  openFlagEditor() {
    this.setData({
      error: '',
      editor: {
        title: '发起复核',
        path: 'reviews/flag',
        summary: ['仅用于异常球友。复核期间暂停新报名和建部，已报名的比赛保留。'],
        fields: [field('nickname', '球场昵称'), field('phone', '登记手机号', 'number')],
      },
    });
  },

  openReviewEditor(e) {
    const { id, action } = e.currentTarget.dataset;
    const app = this.data.reviews.find(r => String(r.id) === String(id));
    if (!app) return;
    const isApprove = action === 'approve';
    this.setData({
      error: '',
      editor: {
        title: isApprove ? '审核通过' : '退回修改',
        path: 'reviews/' + id + '/' + action,
        summary: [app.real_name + ' · ' + app.nickname, '自评起步分 ' + app.initial_rating + ' 分'],
        fields: isApprove
          ? [{ ...field('override_rating', '校准起点分（可选）', 'number', ''), optional: true, placeholder: '留空则按自评分' }]
          : [field('reason', '退回原因')],
      },
    });
  },

  cancelEditor() {
    this.setData({ editor: null, error: '' });
  },

  change(e) {
    this.setData({ ['editor.fields[' + e.currentTarget.dataset.index + '].value']: e.detail.value, error: '' });
  },

  async submitEditor() {
    if (this.data.busy || !this.data.editor) return;
    const { path, fields } = this.data.editor;
    const data = {};
    for (const f of fields) {
      const val = String(f.value === undefined || f.value === null ? '' : f.value).trim();
      if (!val && !f.optional) return this.setData({ error: '请填写' + f.label });
      if (val) data[f.key] = val;
    }
    this.setData({ busy: true, error: '' });
    try {
      if (this.data.editor.games) data.games = readScores(this.data.editor.games);
      await api(path, data);
      this.setData({ editor: null });
      await this.refresh();
      wx.showToast({ title: '已保存', icon: 'none' });
    } catch (err) {
      this.setData({ error: err.message });
    } finally {
      this.setData({ busy: false });
    }
  },

  async refresh() {
    const revision = (this.revision = (this.revision || 0) + 1);
    this.setData({ loading: true, loadError: '' });
    try {
      const meRaw = await api('me');
      if (revision !== this.revision) return;
      if (!meRaw) {
        this.setData({ me: null, records: [], reviews: [], loaded: true });
        return;
      }

      const [cardRes, matchesRes, reviewsRes, requestsRes, clubsRes] = await Promise.allSettled([
        api('me/card'),
        api('matches'),
        meRaw.isPlatformAdmin ? api('reviews') : Promise.resolve([]),
        api('club-requests'),
        meRaw.isPlatformAdmin || (meRaw.managedClubIds || []).length ? api('clubs') : Promise.resolve([]),
      ]);
      if (revision !== this.revision) return;

      const card = cardRes.status === 'fulfilled' && cardRes.value ? cardRes.value : {};
      const matches = matchesRes.status === 'fulfilled' && matchesRes.value ? matchesRes.value : [];
      const reviews = reviewsRes.status === 'fulfilled' && reviewsRes.value ? reviewsRes.value : [];

      const played = card.played || 0;
      const wins = card.wins || 0;
      const losses = Math.max(0, played - wins);
      const winRateText = played ? (card.winRate || 0) + '%' : '—';

      const statusMap = {
        approved: { short: '已登记', cls: 'green', actionText: '已登记，可报名', needAction: false },
        pending: { short: '复核中', cls: 'blue', actionText: reviewLabels.pending, needAction: false },
        rejected: { short: '需修改', cls: 'red', actionText: '资料被退回 · 去修改 ›', needAction: true },
        incomplete: { short: '待完善', cls: 'amber', actionText: '去补填实名与手机号 ›', needAction: true },
      };
      const st = statusMap[meRaw.review_status] || statusMap.incomplete;
      const avatarChar = String(meRaw.nickname || '球').trim().slice(0, 1);

      const me = {
        ...meRaw,
        avatarChar,
        clubDisplay: meRaw.club_name || '暂未绑定主战俱乐部',
        wins,
        losses,
        winRateText,
        reviewShort: st.short,
        reviewTagClass: st.cls,
        reviewActionText: st.actionText,
        needProfileAction: st.needAction,
      };

      const managedClubs = (clubsRes.value || []).filter(c => me.isPlatformAdmin || (me.managedClubIds || []).includes(c.id));
      me.canScore = Boolean(me.isPlatformAdmin || managedClubs.length || me.role === 'city_partner');
      const requests = (requestsRes.value || []).map(r => ({
        ...r,
        title: (r.kind === 'create' ? '建部 · ' : '入会 · ') + r.name,
        applicant: r.nickname + ' · 编号 ' + r.applicant_id + ' · ' + r.city,
        state: { pending: '待审核', approved: '已通过', rejected: '已退回', cancelled: '已撤回' }[r.status],
        detail: r.details ? [orgTypes[r.details.orgType],r.details.city,r.details.district,r.details.address,r.details.tableCount + ' 张球台'].filter(Boolean).join(' · ') : '',
      }));
      const inbox = requests.filter(r => r.canReview);
      const outbox = requests.filter(r => r.mine);
      const decorated = matches.map(m => decorateMatch(m, me));
      const scoreTasks = decorated.filter(m => m.actions.length)
        .map(m => ({ ...m, taskName: labels[m.actions[0]] }))
        .sort((a,b) => Number(a.status === 'confirmed') - Number(b.status === 'confirmed'));
      const todoCount = scoreTasks.filter(m => m.status !== 'confirmed').length;
      const taskError = [requestsRes,clubsRes,matchesRes,reviewsRes].some(r => r.status === 'rejected') ? '部分数据加载失败，请下拉刷新' : '';
      const records = decorated
        .filter(m => m.mine && m.status === 'confirmed')
        .slice(0, 15);

      this.setData({ me, records, reviews, loaded: true, requests, inbox, outbox, managedClubs,
        scoreTasks, todoCount, taskError, selectedClub: null, members: [] });
    } catch (err) {
      if (revision === this.revision) this.setData({ loadError: err.message });
    } finally {
      if (revision === this.revision) this.setData({ loading: false });
    }
  },
});
