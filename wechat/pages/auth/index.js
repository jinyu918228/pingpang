const api = require('../../api');
const theme = require('../../theme');
const { reviewLabels } = require('../../utils');

Page({
  data: {
    largeFont: false,
    busy: false,
    me: null,
    reviewStatusText: '',
    error: '',
    nickname: '',
    real_name: '',
    phone: '',
    wechatPhoneConfigured: false,
    gender: 'M',
    city: '',
    region: [],
    regionText: '',
    initial_rating: 1100,
    club_id: '',
    clubDisplay: '',
    levels: [],
    clubs: [],
  },

  onLoad() {
    this.loadInit();
  },

  onShow() {
    theme.apply(this);
    if(this.data.me?.privacyReady===false)this.loadInit();
  },

  async loadInit(keepDraft = false) {
    try {
      const [me, meta, clubsRaw] = await Promise.all([
        api('me').catch(() => null),
        api('meta'),
        api('clubs').catch(() => []),
      ]);
      const levels = (meta.startingLevels || []).map(l => ({
        points: l.points,
        shortTitle: String(l.label || '').split(' · ')[0] || l.label,
      }));
      const clubs = (clubsRaw || []).map(c => ({ id: c.id, displayName: c.name + ' (' + c.city + ')' }));
      if (clubs.length) clubs.unshift({ id: '', displayName: '暂不申请' });
      const next = { levels, clubs, wechatPhoneConfigured: Boolean(meta.wechatPhoneConfigured) };
      if (me) {
        next.me = me;
        next.reviewStatusText = reviewLabels[me.review_status] || '';
        if (keepDraft && me.review_status !== 'approved') {
          this.setData(next);
          return;
        }
        if (me.nickname && me.nickname!==me.real_name && !String(me.nickname).startsWith('微信球友')) next.nickname = me.nickname;
        if (me.real_name) next.real_name = me.real_name;
        if (me.phone) next.phone = me.phone;
        if (me.gender) next.gender = me.gender;
        // Older provisional accounts received a placeholder city before choosing a region.
        if (me.city && me.city !== '未填写' && (me.review_status !== 'incomplete' || me.district)) next.city = me.city;
        if (me.province && me.city && me.district) {
          next.region=[me.province,me.city,me.district];
          next.regionText=next.region.join(' · ');
        }
        if (me.initial_rating) next.initial_rating = me.initial_rating;
        if (me.club_id) {
          const found = clubs.find(c => c.id === me.club_id);
          next.club_id = me.club_id;
          next.clubDisplay = found ? found.displayName : me.club_name || '';
        }
      }
      this.setData(next);
    } catch (err) {
      this.setData({ error: err.message });
    }
  },

  onInput(e) {
    this.setData({ [e.currentTarget.dataset.key]: e.detail.value, error: '' });
  },

  pickGender(e) {
    this.setData({ gender: e.currentTarget.dataset.gender, error: '' });
  },

  pickRegion(e) {
    const region=e.detail.value;
    this.setData({region,regionText:region.join(' · '),city:region[1],error:''});
  },

  pickLevel(e) {
    this.setData({ initial_rating: Number(e.currentTarget.dataset.points), error: '' });
  },

  pickClub(e) {
    const chosen = this.data.clubs[e.detail.value];
    if (!chosen) return;
    this.setData({ club_id: chosen.id, clubDisplay: chosen.displayName });
  },

  backToEvents() {
    wx.switchTab({ url: '/pages/events/index' });
  },

  async ensureWechatSession() {
    const extra = this.data.nickname.trim() ? { nickname: this.data.nickname.trim() } : {};
    const authRes = await api.wechatLogin(extra);
    await this.loadInit(true);
    return authRes;
  },

  async handleWechatLogin() {
    if (this.data.busy) return;
    this.setData({ busy: true, error: '' });
    try {
      const authRes = await this.ensureWechatSession();
      if(this.data.me?.privacyReady===false){wx.navigateTo({url:'/pages/privacy/index'});return;}
      if (!authRes.needsProfile) {
        wx.showToast({ title: '微信登录成功', icon: 'none' });
        wx.switchTab({ url: '/pages/events/index' });
        return;
      }
      wx.showToast({ title: '已微信登录，请补填资料', icon: 'none' });
    } catch (err) {
      this.setData({ error: err.message });
    } finally {
      this.setData({ busy: false });
    }
  },

  async onGetPhoneNumber(e) {
    const code = e && e.detail && e.detail.code;
    if (!code) {
      wx.showToast({ title: '请直接输入 11 位手机号', icon: 'none' });
      return;
    }
    this.setData({ busy: true, error: '' });
    try {
      if (!this.data.me) await this.ensureWechatSession();
      const res = await api('auth/wechat-phone', { code });
      if (res && res.phone) {
        this.setData({ phone: res.phone });
        wx.showToast({ title: '已获取微信手机号', icon: 'none' });
      }
    } catch (err) {
      wx.showToast({ title: err.message || '请手工输入手机号', icon: 'none' });
    } finally {
      this.setData({ busy: false });
    }
  },

  async submitProfile() {
    if (this.data.busy) return;
    const nickname = this.data.nickname.trim();
    const realName = this.data.real_name.trim();
    const phone = this.data.phone.trim();
    const city = this.data.city.trim() || '未填写';

    if (!realName) return this.setData({ error: '请填写您的真实姓名' });
    if (!/^1[3-9]\d{9}$/.test(phone)) return this.setData({ error: '请输入有效的 11 位手机号' });

    this.setData({ busy: true, error: '' });
    try {
      if (!this.data.me) {
        await this.ensureWechatSession();
      }
      const entry = {
        nickname: nickname || undefined,
        real_name: realName,
        phone,
        gender: this.data.gender,
        city,
        initial_rating: Number(this.data.initial_rating) || 1100,
        club_id: this.data.club_id || undefined,
      };
      let result=await api('reapply',entry);
      if(result.needsPhoneConfirmation){
        const choice=await wx.showModal({
          title:'请核对登记手机号',
          content:'该号码已有登记。同号不会合并账号、战绩或权限。'+(this.data.me?.review_status==='incomplete'?'如需找回原电脑账号，请先返回并点「找回原账号」。':'')+'号码填错或无法找回时，请联系平台核实。',
          cancelText:'返回核对',confirmText:'独立登记',
        });
        if(!choice.confirm)return;
        result=await api('reapply',{...entry,confirm_separate:true});
      }
      if (this.data.region.length===3) {
        try {await api('community/region',{region:this.data.region});}
        catch (err) {
          wx.showModal({title:'参赛资料已保存',content:'常住地区未保存，请稍后在「我的」补充。'+err.message,
            showCancel:false,complete:()=>this.backToEvents()});
          return;
        }
      }
      wx.showToast({ title: result.review_status === 'approved' ? '已登记，可报名' : '资料已提交复核', icon: 'none' });
      wx.switchTab({ url: '/pages/events/index' });
    } catch (err) {
      this.setData({ error: err.message });
    } finally {
      this.setData({ busy: false });
    }
  },
});
