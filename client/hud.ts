// HUD 全部用 DOM 实现。玩家名字只通过 textContent 写入。
import { TEAM_CSS, TEAM_NAMES } from '../shared/constants';

const $ = (id: string) => document.getElementById(id)!;

export interface RosterEntry {
  id: number;
  name: string;
  team: number;
  kills: number;
  deaths: number;
  ping: number;
  alive: boolean;
}

/** 购买菜单里的一张商品卡片 */
export interface BuyCard {
  /** SHOP 下标 */
  idx: number;
  name: string;
  price: number;
  stat: string;
  owned: boolean;
  poor: boolean;
  img: string;
  /** 右上角的小标签（例如已有 1/2） */
  have: string;
}

export class Hud {
  private root = $('hud');
  private hpEl = $('hp');
  private healthBox = $('health');
  private ammoBox = $('ammo');
  private magEl = $('mag');
  private reserveEl = $('reserve');
  private wnameEl = $('wname');
  private reloadBar = $('reloadbar');
  private reloadFill = this.reloadBar.firstElementChild as HTMLElement;
  private crosshair = $('crosshair');
  private hitmarker = $('hitmarker');
  private dmgFlash = $('damage-flash');
  private dmgInd = $('dmg-indicators');
  private killfeed = $('killfeed');
  private centerMsg = $('center-msg');
  private notice = $('notice');
  private chatBox = $('chat');
  private chatLog = $('chatlog');
  readonly chatInput = $('chatinput') as HTMLInputElement;
  private netinfo = $('netinfo');
  private scoreboard = $('scoreboard');
  private s0 = $('score0');
  private s1 = $('score1');
  private alive0 = $('alive0');
  private alive1 = $('alive1');
  private timerEl = $('timer');
  private phaseEl = $('phase');
  private banner = $('banner');
  private moneyEl = $('money-val');
  private cashPops = $('cash-pops');
  private armorBox = $('armor-box');
  private armorEl = $('armor');
  private helmetEl = $('helmet');
  private buyHint = $('buyhint');
  private spectateEl = $('spectate');
  private scopeEl = $('scope');
  private buyMenu = $('buymenu');
  private bmGrid = $('bm-grid');
  private bmMoney = $('bm-money');
  private bmTime = $('bm-time');
  private bmMsg = $('bm-msg');
  private bmHint = $('bm-hint');
  private nadesEl = $('nades');
  private flashEl = $('flashbang');
  private fogEl = $('smokefog');
  private role0 = $('role0');
  private role1 = $('role1');
  private progressEl = $('progress');
  private progressLabel = this.progressEl.querySelector('.label') as HTMLElement;
  private progressFill = this.progressEl.querySelector('.bar i') as HTMLElement;
  private actionHint = $('actionhint');
  private equipEl = $('equip');
  private bombMark = $('bombmark');
  private bombMarkTitle = this.bombMark.querySelector('b') as HTMLElement;
  private bombMarkSub = this.bombMark.querySelector('span') as HTMLElement;

  private hitTimer = 0;
  private flashTimer = 0;
  private noticeTimer = 0;
  private bannerTimer = 0;
  private bmMsgTimer = 0;
  private last = {
    hp: -1, mag: -1, res: -1, w: '', gap: -1, center: '', money: -1, armor: -1, helmet: false,
    timer: '', phase: '', alive: '', hint: '', spec: '', bm: '', roles: '', prog: '', action: '', equip: '', mark: '',
    nades: '', flash: -1, fog: -1,
  };

  show(v: boolean) {
    this.root.classList.toggle('hidden', !v);
  }

  setMoney(v: number) {
    if (v === this.last.money) return;
    this.last.money = v;
    this.moneyEl.textContent = String(v);
  }

  cash(amount: number, reason: string) {
    const el = document.createElement('div');
    el.className = 'cash-pop';
    el.textContent = `+$${amount} ${reason}`;
    this.cashPops.appendChild(el);
    setTimeout(() => el.classList.add('out'), 2200);
    setTimeout(() => el.remove(), 3100);
  }

  setArmor(armor: number, helmet: boolean) {
    if (armor === this.last.armor && helmet === this.last.helmet) return;
    this.last.armor = armor;
    this.last.helmet = helmet;
    this.armorEl.textContent = String(armor);
    this.armorBox.classList.toggle('none', armor <= 0);
    this.helmetEl.style.display = helmet && armor > 0 ? '' : 'none';
  }

  setRound(timer: string, low: boolean, phase: string, bomb = false) {
    if (timer !== this.last.timer) {
      this.last.timer = timer;
      this.timerEl.textContent = timer;
    }
    this.timerEl.classList.toggle('low', low && !bomb);
    this.timerEl.classList.toggle('bomb', bomb);
    if (phase !== this.last.phase) {
      this.last.phase = phase;
      this.phaseEl.textContent = phase;
    }
  }

  /** 两队名字下方的阵营（进攻 / 防守），空字符串表示不显示 */
  setRoles(r0: string, r1: string) {
    const key = `${r0}|${r1}`;
    if (key === this.last.roles) return;
    this.last.roles = key;
    this.role0.textContent = r0;
    this.role1.textContent = r1;
  }

  /** 安放 / 拆除进度条；frac < 0 隐藏 */
  setProgress(label: string, frac: number, defuse = false) {
    const on = frac >= 0;
    const key = on ? `${label}|${defuse}` : '';
    if (key !== this.last.prog) {
      this.last.prog = key;
      this.progressEl.classList.toggle('on', on);
      this.progressEl.classList.toggle('defuse', defuse);
      this.progressLabel.textContent = label;
    }
    if (on) this.progressFill.style.width = `${Math.round(Math.min(1, frac) * 100)}%`;
  }

  /** 炸弹相关的操作提示 */
  setActionHint(text: string, defend = false) {
    const key = `${text}|${defend}`;
    if (key === this.last.action) return;
    this.last.action = key;
    this.actionHint.textContent = text;
    this.actionHint.classList.toggle('def', defend);
  }

  /** 血量栏旁边的装备标记：炸弹 / 拆弹器 */
  setEquip(text: string, cls: '' | 'bomb' | 'kit') {
    const key = `${text}|${cls}`;
    if (key === this.last.equip) return;
    this.last.equip = key;
    this.equipEl.textContent = text;
    this.equipEl.className = `equip ${cls}`;
  }

  /** 屏幕上标出炸弹的位置；x 为 null 时隐藏 */
  setBombMarker(x: number | null, y = 0, title = '', sub = '') {
    if (x === null) {
      if (this.last.mark !== '') {
        this.last.mark = '';
        this.bombMark.classList.remove('on');
      }
      return;
    }
    const key = `${title}|${sub}`;
    if (key !== this.last.mark) {
      this.last.mark = key;
      this.bombMarkTitle.textContent = title;
      this.bombMarkSub.textContent = sub;
      this.bombMark.classList.add('on');
    }
    this.bombMark.style.left = `${Math.round(x)}px`;
    this.bombMark.style.top = `${Math.round(y)}px`;
  }

  /** 每队存活 / 总人数，用小竖条表示 */
  setAlive(alive: number[], total: number[]) {
    const key = `${alive}|${total}`;
    if (key === this.last.alive) return;
    this.last.alive = key;
    for (const [el, t] of [[this.alive0, 0], [this.alive1, 1]] as const) {
      el.textContent = '';
      for (let i = 0; i < total[t]; i++) {
        const pip = document.createElement('i');
        if (i >= alive[t]) pip.className = 'dead';
        el.appendChild(pip);
      }
    }
  }

  showBanner(title: string, sub: string, color: string, ms = 4500) {
    this.banner.querySelector('.title')!.textContent = title;
    this.banner.querySelector('.sub')!.textContent = sub;
    (this.banner.querySelector('.title') as HTMLElement).style.color = color;
    this.banner.style.borderTopColor = color;
    this.banner.classList.add('show');
    clearTimeout(this.bannerTimer);
    this.bannerTimer = window.setTimeout(() => this.banner.classList.remove('show'), ms);
  }

  hideBanner() {
    this.banner.classList.remove('show');
  }

  setBuyHint(text: string) {
    if (text === this.last.hint) return;
    this.last.hint = text;
    this.buyHint.textContent = text;
  }

  setSpectate(text: string) {
    if (text === this.last.spec) return;
    this.last.spec = text;
    this.spectateEl.textContent = text;
  }

  setScope(on: boolean) {
    this.scopeEl.classList.toggle('on', on);
  }

  // ---------------------------------------------------------------- 购买菜单

  get buyMenuEl() {
    return this.buyMenu;
  }

  showBuyMenu(v: boolean) {
    this.buyMenu.classList.toggle('hidden', !v);
    if (!v) this.last.bm = '';
  }

  /**
   * 购买菜单：每个分组一个框，里面是带图片的商品卡片。
   * 键盘两步选：先按数字选分组（active），再按数字买这个分组里的商品；鼠标直接点卡片。
   * @param active 当前选中的分组下标，-1 表示还没选
   */
  renderBuyMenu(
    groups: { title: string; items: BuyCard[] }[],
    money: number, time: string, active: number, onBuy: (idx: number) => void, onGroup: (g: number) => void,
  ) {
    this.bmMoney.textContent = String(money);
    this.bmTime.textContent = time;
    const key = JSON.stringify([groups, active]);
    if (key === this.last.bm) return;
    this.last.bm = key;
    this.bmHint.textContent = active < 0
      ? '先按数字键选分类，再按数字键购买；也可以直接点击 · 按 B 或点击空白处返回游戏'
      : `「${groups[active]?.title ?? ''}」：按数字键购买 · 退格键返回分类 · 按 B 返回游戏`;
    this.bmGrid.textContent = '';
    groups.forEach((g, gi) => {
      const col = document.createElement('div');
      col.className = 'bm-col' + (active === gi ? ' active' : active >= 0 ? ' dim' : '');
      const h = document.createElement('h3');
      const hk = document.createElement('span');
      hk.className = 'key';
      hk.textContent = String(gi + 1);
      h.append(hk, g.title);
      h.addEventListener('click', (e) => {
        e.stopPropagation();
        onGroup(gi);
      });
      col.appendChild(h);
      const row = document.createElement('div');
      row.className = 'bm-items';
      g.items.forEach((it, n) => {
        const b = document.createElement('button');
        b.className = 'bm-item' + (it.owned ? ' owned' : '') + (it.poor ? ' poor' : '');
        const k = document.createElement('span');
        k.className = 'key';
        k.textContent = String(n + 1);
        const pic = document.createElement('div');
        pic.className = 'pic';
        if (it.img) {
          const img = document.createElement('img');
          img.src = it.img;
          img.alt = '';
          img.draggable = false;
          pic.appendChild(img);
        }
        const line = document.createElement('div');
        line.className = 'row';
        const nm = document.createElement('span');
        nm.className = 'nm';
        nm.textContent = it.name;
        const pr = document.createElement('span');
        pr.className = 'pr';
        pr.textContent = `$${it.price}`;
        line.append(nm, pr);
        const st = document.createElement('div');
        st.className = 'st';
        st.textContent = it.stat;
        b.append(k, pic, line, st);
        if (it.have) {
          const hv = document.createElement('span');
          hv.className = 'have';
          hv.textContent = it.have;
          b.appendChild(hv);
        }
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          onBuy(it.idx);
        });
        row.appendChild(b);
      });
      col.appendChild(row);
      this.bmGrid.appendChild(col);
    });
  }

  /** 身上的投掷物：图片 + 数量，手里拿着的那种高亮 */
  setNades(list: { img: string; name: string; n: number; on: boolean }[]) {
    const key = list.map((l) => `${l.name}${l.n}${l.on ? '*' : ''}`).join('|');
    if (key === this.last.nades) return;
    this.last.nades = key;
    this.nadesEl.textContent = '';
    for (const l of list) {
      const d = document.createElement('div');
      d.className = 'nd' + (l.on ? ' on' : '');
      d.title = l.name;
      if (l.img) {
        const img = document.createElement('img');
        img.src = l.img;
        img.alt = l.name;
        d.appendChild(img);
      } else {
        d.append(l.name);
      }
      d.append(`×${l.n}`);
      this.nadesEl.appendChild(d);
    }
  }

  /** 闪光弹的白屏，0..1 */
  setFlash(a: number) {
    const v = Math.round(a * 50) / 50;
    if (v === this.last.flash) return;
    this.last.flash = v;
    this.flashEl.style.opacity = String(v);
  }

  /** 人在烟雾里时盖一层灰，0..1 */
  setSmoke(a: number) {
    const v = Math.round(a * 40) / 40;
    if (v === this.last.fog) return;
    this.last.fog = v;
    this.fogEl.style.opacity = String(v);
  }

  buyMessage(text: string) {
    this.bmMsg.textContent = text;
    clearTimeout(this.bmMsgTimer);
    this.bmMsgTimer = window.setTimeout(() => (this.bmMsg.textContent = ''), 2000);
  }

  setHealth(hp: number) {
    if (hp === this.last.hp) return;
    this.last.hp = hp;
    this.hpEl.textContent = String(Math.max(0, hp));
    this.healthBox.classList.toggle('low', hp <= 25);
  }

  setAmmo(name: string, mag: number, reserve: number, melee: boolean) {
    if (name !== this.last.w) {
      this.last.w = name;
      this.wnameEl.textContent = name;
      this.crosshair.classList.toggle('knife', melee);
    }
    if (mag === this.last.mag && reserve === this.last.res) return;
    this.last.mag = mag;
    this.last.res = reserve;
    this.magEl.textContent = melee ? '—' : String(mag);
    // reserve < 0：投掷物，只显示还有几颗
    this.reserveEl.textContent = melee || reserve < 0 ? '' : `/ ${reserve}`;
    this.ammoBox.classList.toggle('empty', !melee && mag === 0);
  }

  showAmmo(v: boolean) {
    this.ammoBox.style.visibility = v ? '' : 'hidden';
  }

  setReload(frac: number) {
    this.reloadBar.classList.toggle('on', frac >= 0);
    if (frac >= 0) this.reloadFill.style.width = `${Math.round(frac * 100)}%`;
  }

  setCrosshair(gapPx: number) {
    const g = Math.round(gapPx);
    if (g === this.last.gap) return;
    this.last.gap = g;
    this.crosshair.style.setProperty('--gap', `${g}px`);
  }

  showCrosshair(v: boolean) {
    this.crosshair.style.visibility = v ? 'visible' : 'hidden';
  }

  hit(head: boolean, kill: boolean) {
    this.hitmarker.classList.add('show');
    this.hitmarker.classList.toggle('head', head);
    this.hitmarker.classList.toggle('kill', kill);
    clearTimeout(this.hitTimer);
    this.hitTimer = window.setTimeout(() => this.hitmarker.classList.remove('show'), 90);
  }

  /** angle：相对视线方向，0 为正前方，顺时针为正 */
  hurt(angle: number) {
    this.dmgFlash.classList.add('show');
    clearTimeout(this.flashTimer);
    this.flashTimer = window.setTimeout(() => this.dmgFlash.classList.remove('show'), 60);
    const el = document.createElement('div');
    el.className = 'dmg-ind';
    el.style.transform = `rotate(${angle}rad) scale(2.2)`;
    this.dmgInd.appendChild(el);
    requestAnimationFrame(() => requestAnimationFrame(() => (el.style.opacity = '0')));
    setTimeout(() => el.remove(), 1100);
  }

  killFeed(killer: { name: string; team: number } | null, victim: { name: string; team: number }, weapon: string, head: boolean, mine: boolean, icon = '') {
    const row = document.createElement('div');
    row.className = 'kf' + (mine ? ' me' : '');
    if (killer) {
      const k = document.createElement('span');
      k.textContent = killer.name;
      k.style.color = TEAM_CSS[killer.team];
      row.appendChild(k);
    }
    if (icon) {
      const im = document.createElement('img');
      im.src = icon;
      im.alt = weapon;
      im.title = weapon;
      row.appendChild(im);
    } else {
      const w = document.createElement('span');
      w.className = 'w';
      w.textContent = `[${weapon}]`;
      row.appendChild(w);
    }
    if (head) {
      const h = document.createElement('span');
      h.className = 'hs';
      h.textContent = '爆头';
      row.appendChild(h);
    }
    const v = document.createElement('span');
    v.textContent = victim.name;
    v.style.color = TEAM_CSS[victim.team];
    row.appendChild(v);
    this.killfeed.appendChild(row);
    while (this.killfeed.children.length > 6) this.killfeed.firstElementChild!.remove();
    setTimeout(() => (row.style.opacity = '0'), 6000);
    setTimeout(() => row.remove(), 6700);
  }

  setCenter(text: string) {
    if (text === this.last.center) return;
    this.last.center = text;
    this.centerMsg.textContent = '';
    if (!text) return;
    const [line1, big] = text.split('|');
    this.centerMsg.append(line1);
    if (big) {
      const b = document.createElement('span');
      b.className = 'big';
      b.textContent = big;
      this.centerMsg.appendChild(b);
    }
  }

  flashNotice(text: string) {
    this.notice.textContent = text;
    this.notice.classList.add('show');
    clearTimeout(this.noticeTimer);
    this.noticeTimer = window.setTimeout(() => this.notice.classList.remove('show'), 900);
  }

  chat(name: string | null, team: number, text: string) {
    const row = document.createElement('div');
    row.className = 'cl' + (name === null ? ' sys' : '');
    if (name !== null) {
      const b = document.createElement('b');
      b.textContent = name + ':';
      b.style.color = TEAM_CSS[team] ?? '#fff';
      row.appendChild(b);
    }
    row.append(text);
    this.chatLog.appendChild(row);
    while (this.chatLog.children.length > 8) this.chatLog.firstElementChild!.remove();
    setTimeout(() => (row.style.opacity = '0'), 9000);
  }

  setChatOpen(open: boolean) {
    this.chatBox.classList.toggle('open', open);
    if (open) {
      this.chatInput.value = '';
      this.chatInput.focus();
    } else {
      this.chatInput.blur();
    }
  }

  setNet(text: string) {
    this.netinfo.textContent = text;
  }

  setTeamScore(a: number, b: number) {
    this.s0.textContent = String(a);
    this.s1.textContent = String(b);
  }

  showScoreboard(v: boolean) {
    this.scoreboard.classList.toggle('hidden', !v);
  }

  /**
   * @param roles 每队当前阵营的文字（可为空）
   * @param tags 玩家名字后面的小标签（例如携带炸弹）
   */
  renderScoreboard(roster: RosterEntry[], score: number[], myId: number, footer: string,
    roles: string[] = ['', ''], tags: Map<number, string> = new Map()) {
    const sb = this.scoreboard;
    sb.textContent = '';
    for (const team of [0, 1]) {
      const col = document.createElement('div');
      const h = document.createElement('h2');
      const tn = document.createElement('span');
      tn.textContent = TEAM_NAMES[team];
      tn.style.color = TEAM_CSS[team];
      if (roles[team]) {
        const r = document.createElement('small');
        r.textContent = roles[team];
        tn.appendChild(r);
      }
      const ts = document.createElement('span');
      ts.textContent = String(score[team] ?? 0);
      ts.style.color = TEAM_CSS[team];
      h.append(tn, ts);
      col.appendChild(h);
      const table = document.createElement('table');
      const head = document.createElement('tr');
      for (const [t, cls] of [['玩家', ''], ['击杀', 'n'], ['死亡', 'n'], ['延迟', 'n']]) {
        const th = document.createElement('th');
        th.textContent = t;
        if (cls) th.className = cls;
        head.appendChild(th);
      }
      table.appendChild(head);
      const players = roster.filter((p) => p.team === team).sort((a, b) => b.kills - a.kills || a.deaths - b.deaths);
      for (const p of players) {
        const tr = document.createElement('tr');
        if (p.id === myId) tr.classList.add('me');
        if (!p.alive) tr.classList.add('dead');
        const cells: [string, string][] = [[p.name, ''], [String(p.kills), 'n'], [String(p.deaths), 'n'], [String(p.ping), 'n']];
        for (const [t, cls] of cells) {
          const td = document.createElement('td');
          td.textContent = t;
          if (cls) td.className = cls;
          tr.appendChild(td);
        }
        const tag = tags.get(p.id);
        if (tag) {
          const s = document.createElement('span');
          s.className = 'tag';
          s.textContent = tag;
          tr.firstElementChild!.appendChild(s);
        }
        table.appendChild(tr);
      }
      col.appendChild(table);
      sb.appendChild(col);
    }
    const foot = document.createElement('div');
    foot.className = 'foot';
    foot.textContent = footer;
    sb.appendChild(foot);
  }
}
