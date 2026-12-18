const api=require('../../api');
// Reuse one read per image during a list scroll. Never cache case material.
const recent=new Map();
function readPhoto(src){
  if(!src.startsWith('photo/'))return Promise.resolve(src);
  if(src.startsWith('photo/avatar/'))return api(src).then(r=>r.image).catch(()=>'');
  if(!recent.has(src)){
    if(recent.size>=48)recent.delete(recent.keys().next().value);
    recent.set(src,api(src).then(r=>r.image).catch(()=>{recent.delete(src);return '';}));
  }
  return recent.get(src);
}
Component({
  properties:{src:{type:String,observer:'load'},fallback:String},
  data:{file:''},
  lifetimes:{
    ready(){
      this.observer=this.createIntersectionObserver().relativeToViewport({bottom:180,top:180});
      this.observer.observe('.frame',entry=>{
        this.visible=entry.intersectionRatio>0;
        if(this.visible)this.load();
      });
    },
    detached(){this.visible=false;if(this.observer)this.observer.disconnect();}
  },
  methods:{
    async load(){
      const src=this.data.src;
      if(this.previous!==src){this.previous=src;this.setData({file:''});}
      if(!this.visible||!src||this.data.file)return;
      const file=await readPhoto(src);
      if(this.visible&&this.data.src===src)this.setData({file});
    }
  }
});
