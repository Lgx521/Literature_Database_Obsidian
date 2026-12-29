const {Plugin,Notice,TFile,loadPdfJs,requestUrl}=require('obsidian');
module.exports=class LiteratureManager extends Plugin {
  async onload(){
    const saved=await this.loadData?.()||{};
    // The file index can still be empty in onload, even for an existing vault.
    this.layoutReady=false;this.ready=false;this.setupNeeded=false;
    this.settings={language:'auto',...saved};
    this.pdfWork=new PdfWorkQueue();
    LdbI18n.setLanguage(this.settings.language,require('obsidian').getLanguage?.()||'en');
    this.stopped=false;this.snapshot=null;this.navigation={scope:'library',category:'',status:''};this.lastError='';this.timer=null;this.loading=null;
    this.citationQueue=Promise.resolve();this.citationErrors=new Map();this.citationKnown=null;
    this.trashStore=new TrashStore.RecordTrash(this,Engine);
    this.registerView(LIBRARY_VIEW,leaf=>new LiteratureBrowser(leaf,this));
    this.registerView(NAV_VIEW,leaf=>new LibraryNavigation(leaf,this));
    this.registerCommands();
    this.addSettingTab?.(ldbSettingsTab(this));
    this.ribbon=this.addRibbonIcon('library',tr('打开文献管理器'),()=>this.openLibrary());
    this.registerObsidianProtocolHandler('literature-database',params=>this.openLibrary(params.category?{scope:'library',category:params.category}:undefined));
    const relevant=p=>['library.md','reviews.md','submissions.md','collections.md'].includes(p)||p==='temp'||p.startsWith('temp/');
    const changed=(file,old)=>{if(file.path===TagTree.FILE||old===TagTree.FILE){this.tagMap?.catalogChanged();return;}if(this.migrating)return;if(relevant(file.path)||(old&&relevant(old)))this.schedule([file.path,old].filter(Boolean));};
    for(const event of ['modify','create','delete','rename'])this.registerEvent(this.app.vault.on(event,changed));
    this.registerEvent(this.app.workspace.on('file-open',file=>{if(file&&this.ready&&this.settings.redirectSourceFiles)this.redirectLegacy(file.path);}));
    // Workspace activation can fire before Obsidian shows the new tab. Check
    // visibility on the next frame, once per window, rather than missing resume.
    this.resumeFrames=new Map();
    const resumeViews=()=>{
      const views=[...this.app.workspace.getLeavesOfType(LIBRARY_VIEW),...this.app.workspace.getLeavesOfType(NAV_VIEW)].map(l=>l.view);
      for(const win of new Set(views.filter(v=>v.pendingReload||v.pendingRender).map(v=>v.contentEl?.ownerDocument?.defaultView))){
        if(!win||this.resumeFrames.has(win))continue;
        this.resumeFrames.set(win,win.requestAnimationFrame(()=>{
          this.resumeFrames.delete(win);if(this.stopped)return;
          for(const leaf of this.app.workspace.getLeavesOfType(LIBRARY_VIEW)){const v=leaf.view;if(v.pendingReload&&v.contentEl?.ownerDocument?.defaultView===win&&ldbViewVisible(v))v.reload();}
          for(const leaf of this.app.workspace.getLeavesOfType(NAV_VIEW)){const v=leaf.view;if(v.pendingRender&&v.contentEl?.ownerDocument?.defaultView===win&&ldbViewVisible(v))v.render();}
        }));
      }
    };
    for(const event of ['active-leaf-change','layout-change'])this.registerEvent(this.app.workspace.on(event,resumeViews));
    this.app.workspace.onLayoutReady(async()=>{
      if(this.stopped)return;
      this.setupNeeded=!ldbHasSourceFiles(this.app.vault);
      // Resolve installation defaults only once the vault index is available.
      const libraryFile=this.app.vault.getAbstractFileByPath('library.md')||this.app.vault.getAbstractFileByPath('文献库.md');
      let established=false;
      if(libraryFile instanceof TFile)try{established=(await this.app.vault.read(libraryFile)).includes('<!-- library:end -->');}catch(_){}
      if(this.stopped)return;
      this.settings={openOnStartup:established,redirectSourceFiles:established,...this.settings};
      this.layoutReady=true;
      if(this.setupNeeded){
        // Persist fresh-install defaults before the source files can be created.
        try{await this.saveData(this.settings);}catch(error){new Notice(error.message,8000);}
        if(!this.stopped)this.ready=true;return;
      }
      this.migrating=true;
      try{await StorageMigration.migrateVault(this.app.vault);}
      catch(error){this.migrationFailed=true;this.lastError=error.message;new Notice(error.message,12000);return;}
      finally{this.migrating=false;}
      await this.refresh();
      if(this.stopped)return;
      this.ready=true;if(this.settings.openOnStartup)await this.openLibrary();
    });
  }
  registerCommands(){
    this.addCommand({id:'change-language',name:tr('切换界面语言…'),callback:()=>new LanguageModal(this).open()});
    this.addCommand({id:'open-library',name:tr('打开文献管理器'),callback:()=>this.openLibrary()});
    this.addCommand({id:'open-inbox',name:tr('打开收件箱'),callback:()=>this.openLibrary({scope:'inbox'})});
    this.addCommand({id:'add-web-link',name:tr('添加网页'),callback:()=>new WebResourceModal(this,{scope:'inbox'}).open()});
    this.addCommand({id:'new-category',name:tr('新建分类'),callback:()=>new CategoryModal(this).open()});
    this.addCommand({id:'deepseek-beta',name:'DeepSeek Beta',checkCallback:checking=>{if(!ldbDeepSeekAvailable(this))return false;if(!checking)ldbOpenDeepSeek(this);return true;}});
    this.addCommand({id:'refresh-citations',name:tr('重新识别缺失引用'),callback:()=>this.ensureCitationRows(this.snapshot?.library||[]).then(rows=>new Notice(tr('引用识别完成：')+rows.filter(r=>r.bibtex).length+' / '+rows.length)).catch(e=>new Notice(e.message,8000))});
    this.addCommand({id:'cancel-pdf-work',name:tr('取消 PDF 识别与读取'),callback:()=>{this.citationGeneration=(this.citationGeneration||0)+1;this.pdfWork?.cancelAll();new Notice(tr('已取消 PDF 任务'));}});
    this.addCommand({id:'refresh',name:tr('重新读取本地数据'),callback:()=>this.refresh(true)});
  }
  async setDeepSeekBetaEnabled(enabled){
    if(this.deepSeekSettingBusy)throw new Error(tr('请等待设置保存完成'));
    this.deepSeekSettingBusy=true;
    try{
      const saved=await this.loadData()||{},next={...this.settings,...saved,deepSeekBetaEnabled:!!enabled};
      await this.saveData(next);this.settings=next;
      if(!enabled){this.deepSeekWork?.stop();this.deepSeekModal?.close();this.deepSeek?.disable();}
      ldbSyncDeepSeekAccess(this);
    }finally{this.deepSeekSettingBusy=false;}
  }
  showLanguageMenu(event){
    const menu=new Menu().setUseNativeMenu(!Platform?.isMobile);
    for(const [value,label] of [['auto',tr('跟随 Obsidian')],['zh','中文'],['en','English']]){
      menu.addItem(item=>item.setTitle(label).setChecked(this.settings.language===value).onClick(()=>this.changeLanguage(value).catch(e=>new Notice(e.message,8000))));
    }
    const rect=event.currentTarget.getBoundingClientRect();menu.showAtPosition({x:rect.left,y:rect.bottom},event.currentTarget.ownerDocument);
  }
  async changeLanguage(language){
    if(!['auto','zh','en'].includes(language))return;
    if(this.hasPendingEdit()||this.childPlacementModal||this.importing||this.migrating||this.groupDrag||this.app.workspace.getLeavesOfType(NAV_VIEW).some(l=>l.view?.renaming))throw new Error(tr('切换前请保存或取消编辑，并关闭其他文献库对话框。'));
    this.membershipMenu?.close();
    // Save before changing the UI; a failed settings write leaves the active language intact.
    const previous=this.settings,settings={...previous,language};await this.saveData(settings);
    // A user may start typing while settings are being written. Never rebuild that draft.
    if(this.hasPendingEdit()||this.importing){await this.saveData(previous);throw new Error(tr('切换前请保存或取消编辑，并关闭其他文献库对话框。'));}
    this.settings=settings;
    LdbI18n.setLanguage(language,require('obsidian').getLanguage?.()||'en');
    this.registerCommands();this.ribbon?.setAttribute('aria-label',tr('打开文献管理器'));
    for(const leaf of this.app.workspace.getLeavesOfType(LIBRARY_VIEW))if(leaf.view instanceof LiteratureBrowser&&!leaf.view.dirty()){
      const state=leaf.view.getState();await leaf.view.onOpen();await leaf.setViewState({type:LIBRARY_VIEW,state});
    }
    for(const leaf of this.app.workspace.getLeavesOfType(NAV_VIEW))await leaf.setViewState({type:NAV_VIEW,state:leaf.getViewState().state});
    this.renderNavigation();this.app.workspace.requestSaveLayout();
  }
  legacyRoute(path){
    path=StorageMigration.canonicalPath(path);
    if(path==='library.md'||path==='首页.md')return {scope:'library',category:this.snapshot?.categories[0]||''};
    if(path==='阅读队列.md')return {scope:'library',status:'待读'};
    if(path==='reviews.md')return {scope:'reviews'};
    if(path==='submissions.md')return {scope:'submissions'};
    if(path==='collections.md')return {scope:'projects'};
    return null;
  }
  async redirectLegacy(path){
    const nav=this.legacyRoute(path);if(!nav||this.redirecting)return;
    this.redirecting=true;
    try{
      const sourceLeaf=this.app.workspace.getMostRecentLeaf();
      await this.openLibrary(nav);
      if(sourceLeaf?.getViewState().type==='markdown'&&sourceLeaf.getViewState().state?.file===path)sourceLeaf.detach();
    }catch(e){new Notice(e.message);}finally{this.redirecting=false;}
  }
  async showNavigation(){
    let leaf=this.app.workspace.getLeavesOfType(NAV_VIEW)[0];
    if(!leaf){leaf=this.app.workspace.getLeftLeaf(false);if(!leaf)return;await leaf.setViewState({type:NAV_VIEW,active:true});}
    this.app.workspace.leftSplit?.expand();await this.app.workspace.revealLeaf(leaf);this.renderNavigation();
  }
  async openLibrary(nav){
    if(this.layoutReady===false){new Notice(tr('正在读取本地文献…'));return;}
    if(this.setupNeeded){new LibrarySetupModal(this).open();return;}
    let leaf=this.app.workspace.getLeavesOfType(LIBRARY_VIEW)[0];
    if(!leaf){leaf=this.app.workspace.getLeaf('tab');await leaf.setViewState({type:LIBRARY_VIEW,state:{scope:'library',category:this.snapshot?.categories[0]||''},active:true});}
    if(leaf.isDeferred)await leaf.loadIfDeferred();
    if(Platform.isMobile)this.app.workspace.leftSplit?.collapse();else await this.showNavigation();
    await this.app.workspace.revealLeaf(leaf);
    this.app.workspace.setActiveLeaf?.(leaf,{focus:true});
    if(leaf.view instanceof LiteratureBrowser){
      if(nav)await leaf.view.navigate(nav);
      else if(leaf.view.pendingReload)await leaf.view.reload();
    }
    if(nav?.revealPaths?.length&&leaf.view instanceof LiteratureBrowser){
      const view=leaf.view;view.contentEl.ownerDocument.defaultView.requestAnimationFrame(()=>{
        if(view.closed||view.dirty())return;
        const row=view.rows.find(r=>r.path===view.selectedPath);if(!row||!nav.revealPaths.includes(row.pdfPath||row.path))return;
        view.revealSelection(true);view.listEl?.focus({preventScroll:true});
      });
    }
  }
  renderNavigation(){this.deepSeekModal?.refreshSources();for(const leaf of this.app.workspace.getLeavesOfType(NAV_VIEW))if(leaf.view instanceof LibraryNavigation)leaf.view.render();}
  stagingGroup(scope){const groups=this.snapshot?.groups[scope]||[];return groups.includes('暂存区')?'暂存区':groups.includes('待确定 venue')?'待确定 venue':'暂存区';}
  async remapGroup(scope,from,to){
    if(this.navigation?.scope===scope&&this.navigation.category===from)this.navigation.category=to;
    for(const leaf of this.app.workspace.getLeavesOfType(LIBRARY_VIEW)){
      const view=leaf.view;if(!(view instanceof LiteratureBrowser)||view.scope!==scope)continue;
      if(view.filters.category===from){view.filters.category=to;view.selectedPath='';}
      await view.reload();view.remember();
    }
    this.renderNavigation();
  }
  async renameGroup(scope,from,to){
    if(!['library','projects'].includes(scope)&&!TRACK_FILES[scope])throw new Error(tr('无效分类类型'));
    return this.recordAction(async()=>{
      to=to.trim();
      const childViews=this.app.workspace.getLeavesOfType(LIBRARY_VIEW).map(l=>l.view).filter(v=>v.scope===scope&&v.filters?.category===from).map(view=>({view,subgroup:view.filters.subgroup}));
      if(this.snapshot.collections&&['library','projects'].includes(scope))await this.mutate(COLLECTION_SOURCE,text=>Collections.rename(text,scope,from,to));
      else await this.mutate(scope==='library'?LIBRARY_SOURCE:TRACK_FILES[scope],text=>scope==='library'?Engine.renameCategory(text,from,to):Engine.renameTrackerGroup(text,TRACK_FILES[scope],from,to));
      await this.remapGroup(scope,from,to);
      for(const {view,subgroup} of childViews)if(subgroup!==undefined&&subgroup!==null){view.filters.subgroup=subgroup;await view.reload();view.remember();}
    });
  }
  async deleteLibraryCategory(name){
    return this.recordAction(async()=>{
      if(this.snapshot.collections)await this.mutate(COLLECTION_SOURCE,text=>Collections.remove(text,'library',name));
      else await this.mutate(LIBRARY_SOURCE,text=>Engine.deleteCategory(text,name));
      await this.remapGroup('library',name,this.snapshot.categories.includes(Engine.UNFILED_CATEGORY)?Engine.UNFILED_CATEGORY:'');
    });
  }
  groupNames(scope){return scope==='library'?this.snapshot?.categories?.filter(n=>n!==Engine.UNFILED_CATEGORY):scope==='projects'?this.snapshot?.groups.projects:TRACK_FILES[scope]?this.snapshot?.groups[scope]:null;}
  beginGroupDrag(event,scope,name,parent){
    const names=parent?this.snapshot?.collections?.find(g=>g.scope===scope&&g.name===parent)?.subgroups:this.groupNames(scope),editing=this.app.workspace.getLeavesOfType(NAV_VIEW).some(leaf=>leaf.view?.renaming);
    if(this.hasPendingEdit()||this.importing||this.lastError||editing){new Notice(tr('请先保存或取消编辑，并等待当前操作结束'));return false;}
    if(!event.dataTransfer||!names?.includes(name)||(!parent&&scope!=='library'&&Engine.isStagingGroup(name)))return false;
    this.endPaperDrag();const token=Date.now().toString(36)+'-'+Math.random().toString(36).slice(2);
    this.groupDrag={token,scope,name,names:[...names],...(parent?{parent}:{})};event.dataTransfer.setData(GROUP_DRAG,token);event.dataTransfer.effectAllowed='move';return true;
  }
  clearGroupDropIndicators(){
    for(const leaf of this.app.workspace.getLeavesOfType(NAV_VIEW))for(const el of leaf.view?.contentEl?.querySelectorAll('.is-order-before, .is-order-after')||[])el.classList.remove('is-order-before','is-order-after');
  }
  endGroupDrag(){
    if(this.groupDrag)this.suppressGroupClickUntil=Date.now()+250;
    this.groupDrag=null;this.clearGroupDropIndicators();
    for(const leaf of this.app.workspace.getLeavesOfType(NAV_VIEW))for(const el of leaf.view?.contentEl?.querySelectorAll('.is-group-dragging')||[])el.classList.remove('is-group-dragging');
    if(!this.stopped)this.renderNavigation();
  }
  async moveDraggedGroup(token,scope,target,after,parent){
    const drag=this.groupDrag;this.endGroupDrag();
    if(!drag||drag.token!==token)throw new Error(tr('排序拖拽已失效，请重新拖动'));
    if(drag.scope!==scope)throw new Error(tr('请在分类、审稿或投稿各自的区域内排序'));
    if((drag.parent||null)!==(parent||null))throw new Error(tr('请在同一父级内排序'));
    if(parent)return this.recordAction(()=>this.mutate(COLLECTION_SOURCE,text=>Collections.reorderChild(text,scope,parent,drag.name,target,after,drag.names)));
    return this.recordAction(()=>this.snapshot.collections&&['library','projects'].includes(scope)?this.mutate(COLLECTION_SOURCE,text=>Collections.reorder(text,scope,drag.name,target,after,drag.names)):this.mutate(scope==='library'?LIBRARY_SOURCE:TRACK_FILES[scope],text=>Engine.reorderGroups(text,scope,drag.name,target,after,drag.names)));
  }
  async deleteVenue(scope,name){
    if(!TRACK_FILES[scope])throw new Error(tr('无效 Venue 类型'));
    return this.recordAction(async()=>{
      await this.mutate(TRACK_FILES[scope],text=>Engine.deleteTrackerGroup(text,TRACK_FILES[scope],name));
      await this.remapGroup(scope,name,this.stagingGroup(scope));
    });
  }
  async setVenueDeadline(scope,name,value,expected,expectedKey){
    if(['projects','submissions'].includes(scope)&&this.snapshot.collections){
      return this.recordAction(()=>this.mutateDeadlineSources(texts=>DeadlineSharing.update(texts,scope,name,value,expected,expectedKey)));
    }
    if(!TRACK_FILES[scope]||Engine.isStagingGroup(name))throw new Error(tr('请为具体 Venue 设置截止时间'));
    return this.recordAction(()=>this.mutate(TRACK_FILES[scope],text=>Engine.setTrackerDeadline(text,TRACK_FILES[scope],name,value,expected)));
  }
  hasPendingEdit(){return this.recordBusy||!!this.removalModal||this.app.workspace.getLeavesOfType(LIBRARY_VIEW).some(leaf=>leaf.view?.dirty?.()||leaf.getViewState?.().state?.draft);}
  async recordAction(action){
    if(this.hasPendingEdit()||this.importing)throw new Error(tr('请先保存或取消编辑，并等待当前操作结束'));
    this.recordBusy=true;try{return await action();}finally{this.recordBusy=false;}
  }
  async deleteRecord(scope,row){return this.recordAction(()=>this.trashStore.remove(scope,row));}
  async deleteRecords(scope,rows,expectedMemberships=null){
    return this.recordAction(async()=>{
      let done=0;
      try{
        const verifyMemberships=scope==='library'&&expectedMemberships?async()=>{
          const file=this.app.vault.getAbstractFileByPath(COLLECTION_SOURCE),text=await this.app.vault.read(file);
          const actual=Collections.removalPlan(Collections.parse(text).groups,rows.map(r=>r.path)).memberships;
          if(JSON.stringify(actual)!==JSON.stringify(expectedMemberships))throw new Error(tr('文献归属或项目备注已改变，请重新选择删除方式'));
        }:null;
        for(const row of rows){
          // Recheck the whole selection before each archive; earlier archives retain memberships.
          if(verifyMemberships)await verifyMemberships();
          await this.trashStore.remove(scope,row,verifyMemberships);done++;
        }
        return done;
      }
      catch(error){throw new Error((done?tr('已移入 ')+done+tr(' 篇，其余保留。'):'')+error.message);}
    });
  }
  async restoreRecord(folder){return this.recordAction(()=>this.trashStore.restore(folder));}
  async purgeRecord(receipt){return this.recordAction(()=>this.trashStore.purge(receipt.folder,receipt));}
  async runTrashBatch(action,receipts,onProgress=()=>{}){
    if(!['restore','purge'].includes(action))throw new Error(tr('无效回收站操作'));
    // One lock for the whole batch; duplicate filenames are distinct receipts, duplicate selections are not.
    const selected=[...new Map(receipts.map(r=>[r.folder,r])).values()];
    return this.recordAction(async()=>{
      const result={succeeded:[],failed:[]};let done=0;
      const progress=()=>{try{onProgress(done,selected.length);}catch(_){};};progress();
      for(const receipt of selected){
        try{
          if(action==='restore')await this.trashStore.restore(receipt.folder,receipt);
          else await this.trashStore.purge(receipt.folder,receipt);
          result.succeeded.push(receipt.folder);
        }catch(error){result.failed.push({receipt,error:error.message});}
        done++;progress();
      }
      return result;
    });
  }
  async forgetTrashedMembership(receipt){
    if(receipt.scope!=='library')return;
    const file=this.app.vault.getAbstractFileByPath(LIBRARY_SOURCE),text=await this.app.vault.read(file);
    if(Engine.parseLibrary(text).some(r=>r.path===receipt.row.path)||!text.includes('<!-- library:collections -->'))return;
    if((await this.trashStore.list()).some(r=>r.folder!==receipt.folder&&r.scope==='library'&&r.row.path===receipt.row.path))return;
    await this.mutate(COLLECTION_SOURCE,text=>{
      const groups=Collections.parse(text).groups.filter(g=>g.members.some(m=>m.path===receipt.row.path));
      for(const group of groups)text=Collections.change(text,[receipt.row.path],null,{from:{scope:group.scope,name:group.name}});
      return text;
    });
  }
  beginPaperDrag(event,row,scope='library',selected=[row],sourceCategory=''){
    const webInbox=scope==='inbox'&&WebResources.isWeb(row);
    if(scope==='projects'&&!this.snapshot?.collections)return false;
    if(this.hasPendingEdit()||this.lastError){new Notice(tr('请先保存或取消编辑，并等待源数据同步完整'));return false;}
    if(!(['library','projects','reviews','submissions'].includes(scope)||webInbox)||!event.dataTransfer||!this.snapshot?.[scope==='projects'?'library':scope].some(r=>r.path===row.path))return false;
    const token=Date.now().toString(36)+'-'+Math.random().toString(36).slice(2);
    this.dragState={token,scope:webInbox?'library':scope,row:{...row,cells:[...row.cells]},rows:selected.map(r=>({...r,cells:[...r.cells]})),from:sourceCategory?{scope,name:sourceCategory}:null,memberships:this.snapshot.collections?Collections.removalPlan(this.snapshot.collections,selected.map(r=>r.path)).memberships:null};
    event.dataTransfer.setData(PAPER_DRAG,token);event.dataTransfer.effectAllowed=this.snapshot.collections&&(['library','projects'].includes(scope)||webInbox)?'copyMove':'move';return true;
  }
  endPaperDrag(){
    this.dragState=null;
    for(const type of [NAV_VIEW,LIBRARY_VIEW])for(const leaf of this.app.workspace.getLeavesOfType(type))
      for(const el of leaf.view?.contentEl?.querySelectorAll('.is-drop-target, .is-dragging')||[])el.classList.remove('is-drop-target','is-dragging');
  }
  async moveDraggedPaper(token,category,scope='library',move=false,subgroup){
    const drag=this.dragState;this.endPaperDrag();
    if(!drag||drag.token!==token)throw new Error(tr('拖拽已失效，请从当前列表重新拖动'));
    if(this.snapshot.collections&&['library','projects'].includes(drag.scope)&&['library','projects'].includes(scope)){
      move=!!move&&drag.from?.scope===scope;
      const target={scope,name:category,...(subgroup!==undefined?{subgroup}:{})};
      const result=await this.changeMembership(drag.rows||[drag.row],target,move?drag.from:null,move,drag.memberships?{allMemberships:drag.memberships}:null);ldbTransferNotice(result,target);return;
    }
    if(drag.scope!==scope)throw new Error(tr('请在同一类型内移动，审稿和投稿不混入文献库'));
    if(this.hasPendingEdit())throw new Error(tr('请先保存或取消右侧编辑，草稿已保留'));
    if(!(scope==='library'?this.snapshot?.categories:this.snapshot?.groups[scope]).includes(category)&&!(scope!=='library'&&category===this.stagingGroup(scope)))throw new Error(tr('目标分类已改变，请刷新后重试'));
    if(drag.row.category===category)return;
    if(scope==='library')await this.mutate(LIBRARY_SOURCE,text=>Engine.updateLibraryEntry(text,drag.row,{category}));
    else {const r=drag.row;await this.mutate(TRACK_FILES[scope],text=>Engine.updateTracker(text,TRACK_FILES[scope],r,{title:r.filename,pdfPath:r.pdfPath,category,status:r.status,due:r.published,next:r.tldr,notes:r.notes}));}
    new Notice(tr('已移至 ')+(scope!=='library'&&category===this.stagingGroup(scope)?tr('暂存区'):category));
  }
  async pasteInboxFiles(){
    if(this.importing||this.recordBusy)throw new Error(tr('请等待当前操作完成'));
    if(Platform.isDesktopApp){const clipboard=require('electron').clipboard,links=WebResources.links(clipboard.readText?.()||'');if(links.length)return this.importWebLinks(links,{scope:'inbox'});}
    if(!Platform.isDesktopApp||!Platform.isMacOS){new WebResourceModal(this,{scope:'inbox'}).open();return;}
    const files=await InboxImport.readClipboardFiles(require('electron').clipboard);
    if(this.stopped)return;
    return this.importDroppedFiles(files,{scope:'inbox'});
  }
  async importWebLinks(links,nav={scope:'inbox'}){
    const scope=nav.scope,target=['library','projects'].includes(scope)&&nav.category&&nav.category!==Engine.UNFILED_CATEGORY?{scope,name:nav.category,...(typeof nav.subgroup==='string'?{subgroup:nav.subgroup}:{})}:null;
    if(!['inbox','library','projects'].includes(scope))throw Error(tr('网页请加入收件箱、分类或写作项目'));
    let result;
    await this.recordAction(()=>this.mutateDeadlineSources(texts=>{
      result=Engine.planWebIntake(texts[LIBRARY_SOURCE],texts[COLLECTION_SOURCE],links,target,Collections,()=>WebResources.newId(globalThis.crypto));
      return {[LIBRARY_SOURCE]:result.library,[COLLECTION_SOURCE]:result.collections};
    },[LIBRARY_SOURCE,COLLECTION_SOURCE],'web-import'));
    const navScope=target?scope:result.paths.some(path=>this.snapshot.inbox.some(r=>r.path===path))?'inbox':'library';
    await this.openLibrary({scope:navScope,category:target?.name||'',status:'',revealPaths:result.paths,...(!nav.stayInParent&&typeof nav.subgroup==='string'?{subgroup:nav.subgroup}:{})});
    new Notice(tr('网页已收录')+' · '+result.added+tr(' 新增')+(result.existing?' / '+result.existing+tr(' 已存在，保留原内容'):''));return result;
  }
  async importDroppedFiles(files,nav={scope:'inbox'}){
    if(this.importing)throw new Error(tr('正在导入上一批 PDF，请稍候'));
    if(this.recordBusy)throw new Error(tr('请等待当前操作完成'));
    const scope=nav.scope,publicImport=['library','projects'].includes(scope);if(!['inbox','reviews','submissions','library','projects'].includes(scope))throw new Error(tr('无效导入位置'));
    if(scope!=='inbox'&&this.lastError)throw new Error(tr('源数据不完整，请等待同步'));
    const mobile=!!Platform.isMobile;
    if(!mobile&&(!Platform.isDesktopApp||!Platform.isMacOS))throw new Error(tr('保留 Skim 批注的拖拽导入目前支持 Mac；其他设备可将文件放入 temp'));
    const base=mobile?'':this.app.vault.adapter.getBasePath?.();if(!mobile&&!base)throw new Error(tr('无法读取本机仓库路径'));
    const pdfs=files.filter(f=>/\.pdf$/i.test(f.name));
    if(!pdfs.length)throw new Error(tr('请拖入本地 PDF 文件；链接和单独批注文件不会导入'));
    const inputs=mobile?files:pdfs.map(file=>{
      let source='';try{source=require('electron').webUtils?.getPathForFile(file)||'';}catch(_){}
      source=source||file.path||'';
      return {name:file.name,path:source};
    });
    if(!mobile&&inputs.some(f=>!f.path))throw new Error(tr('未取得本地 PDF 路径，请先保存文件，再从 Finder 拖入'));
    const category=scope==='inbox'?'':nav.category||(publicImport?'':this.stagingGroup(scope)),target={scope,name:category,...(typeof nav.subgroup==='string'?{subgroup:nav.subgroup}:{})};
    if(publicImport){
      if(this.hasPendingEdit())throw new Error(tr('请先保存或取消编辑'));
      if(!category||category===Engine.UNFILED_CATEGORY||!this.snapshot?.collections?.some(g=>g.scope===scope&&g.name===category))throw new Error(tr('请拖到已创建的分类或项目'));
      if(target.subgroup&&!this.snapshot.collections.find(g=>g.scope===scope&&g.name===category).subgroups?.includes(target.subgroup))throw new Error(tr('子类已改变，请重新选择'));
    }
    const placementsBefore=publicImport?new Map(this.snapshot.collections.find(g=>g.scope===scope&&g.name===category).members.map(m=>[m.path,{notes:m.notes,subgroup:m.subgroup||''}])):null;
    if(!publicImport&&scope!=='inbox'){
      const file=this.app.vault.getAbstractFileByPath(TRACK_FILES[scope]);if(!file)throw new Error(tr('源表尚未同步'));
      Engine.updateTracker(await this.app.vault.read(file),TRACK_FILES[scope],null,{title:'Validation',pdfPath:'',category,status:'待整理',due:'—',next:'',notes:''});
    }
    let folder=publicImport?'papers':scope==='inbox'?'temp':scope+'/'+(category===this.stagingGroup(scope)?'_staging':category.replace(/[\\/:*?"<>|.]/g,'-').replace(/\s+/g,'-').slice(0,60)||'venue');
    this.importing=true;let importedPaths=[];const progress=new Notice(tr('正在导入 ')+pdfs.length+tr(' 篇 PDF…'),0);
    try{
      const results=mobile?await MobileImport.importFiles(this.app.vault,inputs,{folder}):await InboxImport.importInboxFiles(base,inputs,{folder});
      const added=results.filter(r=>r.path),skipped=results.filter(r=>r.skipped),failed=results.filter(r=>r.error);
      if(publicImport){
        const existing=results.filter(r=>r.existingPath&&this.snapshot.library.some(p=>p.path===r.existingPath));
        importedPaths=[...new Set([...added.map(r=>r.path),...existing.map(r=>r.existingPath)])];
        if(importedPaths.length)try{await this.mutateDeadlineSources(texts=>{
          if(target.subgroup!==undefined&&existing.length){
            const groups=Collections.parse(texts[COLLECTION_SOURCE]).groups,paths=existing.map(r=>r.existingPath);
            if(JSON.stringify(Collections.placementState(groups,paths,target))!==JSON.stringify(paths.map(path=>placementsBefore.get(path)||null)))throw new Error(tr('子类或归属已被修改，请重试'));
          }
          let library=texts[LIBRARY_SOURCE];
          for(const path of importedPaths){
            if(!added.some(r=>r.path===path)&&!Engine.parseLibrary(library).some(r=>r.path===path))throw new Error(tr('文献已被其他窗口移除，请重试'));
            library=Engine.addLibraryEntry(library,path);
          }
          return {[LIBRARY_SOURCE]:library,[COLLECTION_SOURCE]:Collections.change(texts[COLLECTION_SOURCE],importedPaths,target)};
        },[LIBRARY_SOURCE,COLLECTION_SOURCE],'import');}catch(error){importedPaths=[];throw new Error(tr('附件保留在 ')+folder+tr('；记录写入失败：')+error.message);}
      }else if(scope!=='inbox'&&added.length){
        try{await this.mutate(TRACK_FILES[scope],text=>{
          for(const r of added)text=Engine.updateTracker(text,TRACK_FILES[scope],null,{title:r.path.split('/').pop(),pdfPath:r.path,category,status:scope==='reviews'?'待审':'准备中',due:'—',next:'',notes:''});return text;
        });}catch(error){throw new Error(tr('附件保留在 ')+folder+tr('；记录写入失败：')+error.message);}
      }
      await this.refresh();
      const revealPaths=publicImport?importedPaths:added.map(r=>r.path);
      if(revealPaths.length&&!this.hasPendingEdit())await this.openLibrary({scope,category,status:'',revealPaths,...(!nav.stayInParent&&typeof nav.subgroup==='string'?{subgroup:nav.subgroup}:{})});
      const summary=[tr`已导入 ${added.length} 篇 PDF`];
      const attached=added.reduce((n,r)=>n+r.attachments,0);if(attached)summary.push(tr`保留 ${attached} 个批注附件`);
      if(added.some(r=>r.collision))summary.push(tr('重名文件放入独立子目录，文件名和原件保持不变'));
      if(skipped.length)summary.push(tr`${skipped.length} 篇已在本库，保留原位置`);
      if(failed.length)summary.push(...failed.map(r=>r.name+'：'+r.error));
      if(files.some(f=>!/\.(pdf|skim|fdf|xfdf)$/i.test(f.name)))summary.push(tr('已忽略非 PDF 文件'));
      new Notice(summary.join('\n'),failed.length?15000:8000);return results;
    }finally{progress.hide();this.importing=false;if(importedPaths.length&&typeof loadPdfJs==='function')this.ensureCitationRows(this.snapshot.library.filter(r=>importedPaths.includes(r.path))).catch(e=>new Notice(e.message,8000));}
  }
  choosePDFs(nav,doc){
    if(this.hasPendingEdit()||this.importing||this.recordBusy){new Notice(tr('请先保存或取消编辑，并等待当前操作结束'));return;}
    this.mobilePicker?.remove();
    const input=doc.createElement('input');input.type='file';input.accept='.pdf,.skim,.fdf,.xfdf';input.multiple=true;input.hidden=true;
    this.mobilePicker=input;doc.body.appendChild(input);
    const cleanup=()=>{input.remove();if(this.mobilePicker===input)this.mobilePicker=null;};
    input.addEventListener('cancel',cleanup,{once:true});
    input.addEventListener('change',()=>{const files=Array.from(input.files||[]);cleanup();if(files.length&&!this.stopped)this.importDroppedFiles(files,nav).catch(e=>new Notice(e.message,10000));},{once:true});
    this.register?.(cleanup);input.click();
  }
  schedule(paths=['*']){
    if(this.stopped)return;this.refreshDirty??=new Set();for(const path of paths)this.refreshDirty.add(path);
    clearTimeout(this.timer);this.timer=setTimeout(()=>{this.timer=null;this.refresh(false,[]);},300);
  }
  async refresh(notify=false,paths=['*']){
    if(this.stopped||this.layoutReady===false||this.setupNeeded||this.ddlWriting||this.migrating||this.migrationFailed)return;
    clearTimeout(this.timer);this.timer=null;this.refreshDirty??=new Set();for(const path of paths)this.refreshDirty.add(path);
    if(this.loading)return this.loading;
    this.loading=(async()=>{do{const dirty=this.refreshDirty;this.refreshDirty=new Set();await this.loadSnapshot(dirty);}while(!this.stopped&&this.refreshDirty.size);})();
    try{await this.loading;if(notify&&!this.lastError)new Notice(tr('本地列表已更新'));}finally{this.loading=null;}
  }
  async loadSnapshot(dirty=new Set(['*'])){
    const previous=this.snapshot,previousError=this.lastError;
    try{
      this.snapshotCache??=new SnapshotCache(Engine,Collections,DeadlineSharing,TFile,tr);
      const snapshot=await this.snapshotCache.read(this.app.vault,dirty);if(this.stopped){this.snapshotCache.clear();return;}
      this.snapshot=snapshot;this.lastError='';
      const library=snapshot.library,added=this.citationKnown?library.filter(r=>!WebResources.isWeb(r)&&!this.citationKnown.has(r.path)):[];this.citationKnown=new Set(library.map(r=>r.path));
      if(added.length&&!this.importing&&typeof loadPdfJs==='function')this.ensureCitationRows(added).catch(e=>new Notice(e.message,8000));
    }catch(e){if(this.stopped){this.snapshotCache?.clear();return;}const message=tr('保留上次列表：')+e.message;if(message!==this.lastError)new Notice(message,8000);this.lastError=message;}
    if(this.snapshot===previous&&this.lastError===previousError)return;
    for(const leaf of this.app.workspace.getLeavesOfType(LIBRARY_VIEW))if(leaf.view instanceof LiteratureBrowser)await leaf.view.reload();
    this.renderNavigation();
  }
  async mutate(name,transform){
    if(this.lastError)throw new Error(tr('源数据不完整，暂不能保存'));
    const vault=this.app.vault,file=vault.getAbstractFileByPath(name);if(!(file instanceof TFile))throw new Error(tr('源文件尚未同步'));
    const before=await vault.read(file),after=transform(before);if(after===before)return;
    const folder='.maintenance-backups';if(!await vault.adapter.exists(folder))await vault.adapter.mkdir(folder);
    const stamp=new Date().toISOString().replace(/[:.]/g,'-');
    await vault.adapter.write(`${folder}/${name.replace(/\.md$/,'')}-edit-${stamp}-${Math.random().toString(36).slice(2,8)}.md`,before);
    await vault.process(file,current=>{if(current!==before)throw new Error(tr('备份期间文件发生变化，请重试；草稿已保留'));return after;});
    await this.refresh(false,[name]);
  }
  async renameTagBranch(node,name,expectedCatalog,origin=null){
    const views=this.app.workspace.getLeavesOfType(LIBRARY_VIEW).map(l=>l.view);
    if(this.stopped||this.recordBusy||this.importing||this.lastError||views.some(v=>v.editing||v.saving||(v!==origin&&v.dirty?.())))throw Error(tr('请先保存或取消编辑，并等待当前操作结束'));
    this.recordBusy=true;if(origin)origin.saving=true;
    try{
      const vault=this.app.vault,library=await vault.read(vault.getAbstractFileByPath(LIBRARY_SOURCE)),catalog=await TagTree.read(vault);
      if(catalog.text!==expectedCatalog)throw Error(tr('标签目录已改变，请重新打开；输入已保留'));
      if(origin?.dirty?.()){
        const fresh=Engine.parseLibrary(library).find(r=>r.path===origin.detailRow?.path);
        if(JSON.stringify(fresh?.cells)!==JSON.stringify(origin.detailRow?.cells))throw Error(tr('源表发生并发修改，请重试'));
      }
      const change=TagRename.plan(library,catalog.text,node,name);
      await SourceTransaction.write(vault,change.before,change.after,'tag-rename');
      const updated=Engine.parseLibrary(change.after[LIBRARY_SOURCE]),mapping=new Map(Object.entries(change.mapping).map(([a,b])=>[TagTree.fold(a),b]));
      for(const view of views){
        if(view.filters?.tags)view.filters.tags=view.filters.tags.map(t=>mapping.get(TagTree.fold(t))||t);
        if(view===origin&&view.detailRow){const row=updated.find(r=>r.path===view.detailRow.path);if(row){view.detailRow=view.notesBase=row;view.renderTags();}}
        view.remember?.();
      }
      this.tagFilterMenu?.close();await this.refresh();return change;
    }finally{this.recordBusy=false;if(origin)origin.saving=false;}
  }
  async planTagDeletion(node,expectedCatalog){
    const vault=this.app.vault,catalog=await TagTree.read(vault);if(catalog.text!==expectedCatalog)throw Error(tr('标签目录已改变，请重新打开；输入已保留'));
    return TagRename.removePlan(await vault.read(vault.getAbstractFileByPath(LIBRARY_SOURCE)),catalog.text,node);
  }
  async deleteTagBranch(change,origin){
    const views=this.app.workspace.getLeavesOfType(LIBRARY_VIEW).map(l=>l.view);
    if(this.stopped||this.recordBusy||this.importing||this.lastError||views.some(v=>v.editing||v.saving||(v!==origin&&v.dirty?.())))throw Error(tr('请先保存或取消编辑，并等待当前操作结束'));
    if(origin?.detailRow){const row=Engine.parseLibrary(change.before[LIBRARY_SOURCE]).find(r=>r.path===origin.detailRow.path);if(JSON.stringify(row?.cells)!==JSON.stringify(origin.detailRow.cells))throw Error(tr('源表发生并发修改，请重试'));}
    this.recordBusy=true;if(origin)origin.saving=true;
    try{
      await SourceTransaction.write(this.app.vault,change.before,change.after,'tag-delete');
      const updated=Engine.parseLibrary(change.after[LIBRARY_SOURCE]),removed=new Set(change.removed.map(TagTree.fold));
      for(const view of views){if(view.filters?.tags)view.filters.tags=view.filters.tags.filter(t=>!removed.has(TagTree.fold(t)));if(view===origin&&view.detailRow){const row=updated.find(r=>r.path===view.detailRow.path);if(row){view.detailRow=view.notesBase=row;view.renderTags();}}view.remember?.();}
      this.tagFilterMenu?.close();await this.refresh();return change;
    }finally{this.recordBusy=false;if(origin)origin.saving=false;}
  }
  async mutateDeadlineSources(transform,names=[COLLECTION_SOURCE,TRACK_FILES.submissions],label='ddl'){
    if(this.lastError)throw new Error(tr('源数据不完整，暂不能保存'));
    const vault=this.app.vault,files=names.map(n=>vault.getAbstractFileByPath(n));
    if(files.some(f=>!(f instanceof TFile)))throw new Error(tr('源文件尚未同步'));
    const before=Object.fromEntries(await Promise.all(names.map(async(n,i)=>[n,await vault.read(files[i])]))),after=transform(before);
    const changed=names.filter(n=>before[n]!==after[n]);if(!changed.length)return;
    const folder='.maintenance-backups';if(!await vault.adapter.exists(folder))await vault.adapter.mkdir(folder);
    const stamp=new Date().toISOString().replace(/[:.]/g,'-')+'-'+Math.random().toString(36).slice(2,8);
    for(const n of changed)await vault.adapter.write(folder+'/'+n.replace(/\.md$/,'')+'-'+label+'-'+stamp+'.md',before[n]);
    const written=[];this.ddlWriting=true;
    try{
      // Guard both files, including a read-only source used by a selection.
      for(let i=0;i<names.length;i++)if(await vault.read(files[i])!==before[names[i]])throw new Error(tr('备份期间源表发生变化，请重试'));
      for(const n of changed){await vault.process(files[names.indexOf(n)],current=>{if(current!==before[n])throw new Error(tr('源表发生并发修改，请重试'));return after[n];});written.push(n);}
      for(let i=0;i<names.length;i++)if(await vault.read(files[i])!==after[names[i]])throw new Error(tr('保存期间源表发生变化，请重新检查 DDL'));
    }catch(error){
      const failed=[];for(const n of written.reverse())try{await vault.process(files[names.indexOf(n)],current=>{if(current!==after[n])throw new Error(tr('已有外部修改'));return before[n];});}catch(_){failed.push(n);}
      if(failed.length)throw new Error(error.message+'；'+failed.join('、')+tr(' 已有外部修改，未覆盖，原件在维护备份中'));
      throw error;
    }finally{this.ddlWriting=false;await this.refresh();}
  }
  deadlineChoices(scope){return (this.snapshot?.deadlineEntries||[]).filter(g=>g.scope!==(scope==='projects'?'projects':'submissions'));}
  async newCollection(scope,name,selection=null){
    return this.recordAction(async()=>{
      if(this.snapshot.collections&&scope==='projects')await this.mutateDeadlineSources(texts=>DeadlineSharing.create(texts,scope,name,selection,Date.now().toString(36)+'-'+Math.random().toString(36).slice(2)+'-'+Math.random().toString(36).slice(2)));
      else if(this.snapshot.collections)await this.mutate(COLLECTION_SOURCE,text=>Collections.add(text,scope,name));
      else if(scope==='library')await this.mutate(LIBRARY_SOURCE,text=>Engine.addCategory(text,name));
      else throw new Error(tr('集合数据尚未迁移'));
    });
  }
  async newVenue(scope,name,selection=null){
    if(!TRACK_FILES[scope]||Engine.isStagingGroup(name))throw new Error(tr('请输入具体 Venue 名称'));
    return this.recordAction(()=>scope==='submissions'&&this.snapshot.collections?this.mutateDeadlineSources(texts=>DeadlineSharing.create(texts,scope,name,selection,Date.now().toString(36)+'-'+Math.random().toString(36).slice(2)+'-'+Math.random().toString(36).slice(2))):this.mutate(TRACK_FILES[scope],text=>Engine.addTrackerGroup(text,TRACK_FILES[scope],name)));
  }
  async deleteProject(name){
    return this.recordAction(async()=>{await this.mutate(COLLECTION_SOURCE,text=>Collections.remove(text,'projects',name));await this.remapGroup('projects',name,'');});
  }
  async editChild(action,scope,parent,child,value,expected){
    if(!['library','projects'].includes(scope))throw new Error(tr('无效集合类型'));
    return this.recordAction(async()=>{
      const views=this.app.workspace.getLeavesOfType(LIBRARY_VIEW).map(l=>l.view).filter(v=>v.scope===scope&&v.filters?.category===parent&&v.filters.subgroup===child);
      await this.mutate(COLLECTION_SOURCE,text=>{
        if(action==='add')return Collections.addChild(text,scope,parent,value,expected);
        if(action==='rename')return Collections.renameChild(text,scope,parent,child,value,expected);
        if(action==='remove')return Collections.removeChild(text,scope,parent,child,expected);
        throw new Error(tr('无效子类操作'));
      });
      if(action!=='add')for(const view of views){view.filters.subgroup=action==='rename'?value:'';await view.reload();view.remember();}
      this.renderNavigation();
    });
  }
  async changeMembership(rows,target,from=null,move=false,expected=null){
    return this.recordAction(async()=>{
      if(!rows.length)throw new Error(tr('请选择文献'));
      if(target?.scope==='library'&&target.name===Engine.UNFILED_CATEGORY)throw new Error(tr('未分类自动显示没有分类的文献'));
      // Refuse stale drags before changing collection membership; unrelated papers can change.
      const source=this.app.vault.getAbstractFileByPath(LIBRARY_SOURCE),current=Engine.parseLibrary(await this.app.vault.read(source));
      for(const row of rows){const found=current.find(r=>r.path===row.path);if(!found||JSON.stringify(found.cells)!==JSON.stringify(row.cells))throw new Error(tr('文献已在其他窗口或设备中修改，请刷新后重试'));}
      let result;
      const change=text=>{
        const groups=Collections.parse(text).groups,plan=Collections.removalPlan(groups,rows.map(r=>r.path),from);
        if(expected?.allMemberships&&JSON.stringify(plan.memberships)!==JSON.stringify(expected.allMemberships))throw new Error(tr('文献归属或项目备注已改变，请重新选择删除方式'));
        if(!target&&from){
          if(!plan.sourceValid)throw new Error(tr('来源集合已改变，请刷新后重试'));
          if(!plan.canRemove)throw new Error(tr('无法移除唯一归属；请重新操作并选择是否移至回收站'));
        }
        if(expected?.placements&&JSON.stringify(Collections.placementState(groups,rows.map(r=>r.path),expected.target))!==JSON.stringify(expected.placements))throw new Error(tr('子类或归属已被修改，请重试'));
        if(expected?.target&&expected.members){
          const group=groups.find(g=>g.scope===expected.target.scope&&g.name===expected.target.name);
          const actual=group&&rows.map(row=>{const m=group.members.find(m=>m.path===row.path);return m?m.notes:null;});
          if(!group||JSON.stringify(actual)!==JSON.stringify(expected.members))throw new Error(tr('集合归属或项目备注已被修改，请重新打开勾选菜单'));
        }
        // Create the child and place the entire selection in the same guarded
        // source change. Failed validation must never leave an empty child.
        if(expected?.createChild){
          if(!target?.subgroup||from||move||!ldbSameCollection(target,expected.target)||!expected.placements?.every(Boolean))throw new Error(tr('无效子类操作'));
          text=Collections.addChild(text,target.scope,target.name,target.subgroup,expected.createChild);
        }
        const paths=rows.map(r=>r.path),next=Collections.change(text,paths,target,{from,move});
        result=Collections.transferSummary(groups,paths,target,{from,move});return next;
      };
      if(target&&rows.some(r=>r.inbox))await this.mutateDeadlineSources(texts=>{
        let library=texts[LIBRARY_SOURCE];
        for(const row of rows){const fresh=Engine.parseLibrary(library).find(r=>r.path===row.path);if(!fresh||JSON.stringify(fresh.cells)!==JSON.stringify(row.cells))throw Error(tr('文献已在其他窗口或设备中修改，请刷新后重试'));if(fresh.inbox)library=Engine.updateLibraryEntry(library,fresh,{resource:{...fresh.resource,inbox:false}},{kind:'human',name:'user'});}
        const collections=change(texts[COLLECTION_SOURCE]);result.updatedRows=Engine.parseLibrary(library).filter(r=>rows.some(selected=>selected.path===r.path));return {[LIBRARY_SOURCE]:library,[COLLECTION_SOURCE]:collections};
      },[LIBRARY_SOURCE,COLLECTION_SOURCE],'web-file');
      else await this.mutate(COLLECTION_SOURCE,change);
      return result;
    });
  }
  async ensureCitationRows(rows,onProgress=()=>{},options={}){
    const generation=this.citationGeneration||0,cancelled=options.cancelled;options={...options,cancelled:()=>this.stopped||generation!==(this.citationGeneration||0)||!!cancelled?.()};
    if(options.cancelled())return [];
    if(options.titleOnly){
      const current=new Map((this.snapshot?.library||[]).map(r=>[r.path,r])),selected=[...new Set(rows.map(r=>r.path))].map(path=>current.get(path)).filter(Boolean);
      if(selected.every(r=>!Organization.temporaryTitle(r)&&r.title?.trim())){onProgress(selected.length,selected.length);return selected;}
    }
    const run=async()=>{
      const output=[],unique=[...new Map(rows.map(r=>[r.path,r])).values()];
      this.citationTransport??=CitationMetadata.transport(url=>requestUrl({url,throw:false}));
      for(const [index,selected] of unique.entries()){
        if(this.stopped||options.cancelled?.())break;
        let row=this.snapshot?.library.find(r=>r.path===selected.path);if(!row)continue;
        if(WebResources.isWeb(row)){output.push(row);onProgress(index+1,unique.length);continue;}
        if(options.titleOnly&&!Organization.temporaryTitle(row)&&row.title?.trim()){output.push(row);onProgress(index+1,unique.length);continue;}
        let changes={},error='',recognized=false,evidenceSources={};
        try{
          // Existing bibliography and keys are never overwritten by automatic retrieval.
          if(row.bibtex){const entry=getCitations().parseEntry(row.bibtex);if(row.organizing!=='人工完成'&&Organization.temporaryTitle(row)&&CitationMetadata.validTitle(entry.data.title))changes.title=entry.data.title;if(entry.issues.length)error=tr('既有引用缺少')+entry.issues.join('、');else recognized=true;}
          if((!row.bibtex||Organization.needsPublication(row))&&!(options.titleOnly&&(!Organization.temporaryTitle(row)||changes.title))){
            if(!row.path.startsWith('papers/')||row.path.includes('\\')||/[\r\n\0]/.test(row.path)||row.path.split('/').some(p=>!p||p==='.'||p==='..'))throw new Error(tr('只识别公开文献'));
            const file=this.app.vault.getAbstractFileByPath(row.path),indexed=file instanceof TFile;
            // A completed Finder copy can precede Obsidian's file index. Stay within the vault adapter.
            const stat=indexed?file.stat:await this.app.vault.adapter.stat?.(row.path);
            if(!stat||(!indexed&&stat.type!=='file'))throw new Error(tr('PDF 尚未同步到本机'));
            if(stat.size>150*1024*1024)throw new Error(tr('PDF 超过 150 MB，未自动解析'));
            this.pdfWork??=new PdfWorkQueue();
            const evidence=await this.pdfWork.run(async work=>{
              const bytes=indexed?await this.app.vault.readBinary(file):await this.app.vault.adapter.readBinary(row.path);work.check();
              const pdfjs=await loadPdfJs();work.check();return CitationMetadata.readPdf(pdfjs,bytes,{work});
            },{cancelled:()=>this.stopped||!!options.cancelled?.(),owner:this});
            if(this.stopped||options.cancelled?.())break;
            const evidenceRow=Organization.temporaryTitle(row)?{...row,title:''}:row;
            const localTitle=CitationMetadata.pdfTitle(evidence,evidenceRow),localDate=CitationMetadata.pdfPublication(evidence,evidenceRow);
            const result=options.titleOnly?{title:localTitle,published:CitationMetadata.publicationLabel(localDate?.date),publicationSource:localDate?.source,recognized:CitationMetadata.verifiedTitle(localTitle,evidence)}:await CitationMetadata.resolve(evidenceRow,evidence,{request:this.citationTransport,fromCsl:getCitations().fromCsl});
            if(row.organizing!=='人工完成'&&Organization.temporaryTitle(row)&&result.title)changes.title=result.title;
            if(Organization.acceptsPublication(row,result.published)){changes.published=result.published;evidenceSources.published=result.publicationSource;}
            if(!row.bibtex&&result.bibtex){changes.bibtex=result.bibtex;changes.citationSource=result.citationSource;}
            recognized=recognized||result.recognized===true;
            error=error||result.citationError||(!result.title&&!row.title?tr('尚未取得论文篇名'):'');
          }
          // This records successful automatic metadata extraction, not AI enrichment or bibliographic completeness.
          if(recognized&&row.organizing==='待整理')changes.organizing='自动整理';
          if(Object.keys(changes).length){
            if(this.stopped||options.cancelled?.())break;
            if(this.hasPendingEdit()||this.importing)throw new Error(tr('存在未保存编辑，引用暂未写入；保存后再次导出即可'));
            await this.mutate(LIBRARY_SOURCE,text=>{
              const current=Engine.parseLibrary(text).find(r=>r.path===row.path);
              if(!current||['title','published','bibtex','citationSource','organizing','provenance'].some(k=>JSON.stringify(current[k])!==JSON.stringify(row[k])))throw new Error(tr('引用或篇名已被其他窗口修改，请重试'));
              if(changes.bibtex){const key=getCitations().parseEntry(changes.bibtex).key;for(const other of Engine.parseLibrary(text))if(other.path!==row.path&&other.bibtex){let existing;try{existing=getCitations().parseEntry(other.bibtex).key;}catch(_){}if(existing===key)throw new Error(tr('引用键冲突，未覆盖已有引用'));}}
              return Engine.updateLibraryEntry(text,current,changes,{kind:'system',name:'PDF / official metadata',evidence:evidenceSources});
            });
            row=this.snapshot.library.find(r=>r.path===row.path)||row;
          }
        }catch(e){if(this.stopped||options.cancelled?.())break;error=e.message;}
        if(error)this.citationErrors.set(row.path,error);else this.citationErrors.delete(row.path);
        output.push({...row,citationError:error});onProgress(index+1,unique.length);
      }
      return output;
    };
    const task=(this.citationQueue||Promise.resolve()).then(run,run);this.citationQueue=task.then(()=>{},()=>{});return task;
  }
  async saveExport(name,extension,content){
    const folder='exports';if(!await this.app.vault.adapter.exists(folder))await this.app.vault.adapter.mkdir(folder);
    const stem=(name||'references').replace(/[\\/:*?"<>|\x00-\x1f]/g,'-').replace(/^\.+/,'').slice(0,70)||'references';
    const stamp=new Date().toISOString().replace(/[:.]/g,'-');
    const path=folder+'/'+stem+'-'+stamp+'-'+Math.random().toString(36).slice(2,6)+'.'+extension;
    await this.app.vault.create(path,content);return path;
  }
  async revealPDF(path){
    if(!Platform.isDesktopApp||Platform.isMobile)return;
    try{
      const file=this.app.vault.getAbstractFileByPath(path);
      if(!(file instanceof TFile)||file.extension.toLowerCase()!=='pdf'||!await this.app.vault.adapter.exists(file.path))throw new Error(tr('PDF 尚未下载或路径无效'));
      const base=this.app.vault.adapter.getBasePath?.();if(!base)throw new Error(tr('无法读取本机 PDF 路径'));
      const paths=require('path'),fullPath=paths.resolve(base,file.path),relative=paths.relative(base,fullPath);
      if(relative==='..'||relative.startsWith('..'+paths.sep)||paths.isAbsolute(relative))throw new Error(tr('PDF 尚未下载或路径无效'));
      require('electron').shell.showItemInFolder(fullPath);
    }catch(e){new Notice(e.message,8000);}
  }
  async openPDF(path){
    try{
    if(WebResources.ID.test(path)){
      const source=this.app.vault.getAbstractFileByPath(LIBRARY_SOURCE),row=Engine.parseLibrary(await this.app.vault.read(source)).find(r=>r.path===path);
      if(!row)throw Error(tr('文献已发生变化，请重新搜索'));
      const url=WebResources.normalizeURL(row.url);
      if(Platform.isDesktopApp&&!Platform.isMobile)await require('electron').shell.openExternal(url);
      else window.open(url,'_blank','noopener,noreferrer');
      return;
    }
      const file=this.app.vault.getAbstractFileByPath(path);if(!(file instanceof TFile)||file.extension.toLowerCase()!=='pdf')throw new Error(tr('PDF 尚未下载或路径无效'));
      if(Platform.isDesktopApp&&Platform.isMacOS){
        const base=this.app.vault.adapter.getBasePath?.();if(!base)throw new Error(tr('无法读取本机 PDF 路径'));
        // Follow macOS's per-file/default association, with no shell expansion.
        await new Promise((resolve,reject)=>require('child_process').execFile('/usr/bin/open',[require('path').join(base,file.path)],error=>error?reject(new Error(tr('无法通过系统默认应用打开 PDF，请检查文件和默认应用设置'))):resolve()));
      }else if(Platform.isDesktopApp&&typeof this.app.openWithDefaultApp==='function')await this.app.openWithDefaultApp(file.path);
      else await this.app.workspace.getLeaf('tab').openFile(file);
    }catch(e){new Notice(e.message,8000);}
  }
  onunload(){this.stopped=true;this.webResourceModal?.close();this.advancedSearchModal?.close();this.deepSeekModal?.close();this.deepSeekWork?.close();this.deepSeek?.close();for(const [win,frame] of this.resumeFrames||[])win.cancelAnimationFrame(frame);this.resumeFrames?.clear();this.pdfWork?.close();this.tagFilterMenu?.close();this.tagMap?.close(true);this.membershipMenu?.close();this.childPlacementModal?.close();this.removalModal?.close();clearTimeout(this.timer);this.snapshotCache?.clear();this.refreshDirty?.clear();for(const leaf of this.app.workspace.getLeavesOfType(NAV_VIEW))leaf.view.stopCountdowns?.();this.endPaperDrag();this.endGroupDrag();}
};
