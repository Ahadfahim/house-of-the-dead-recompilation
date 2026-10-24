import type { Role, RosterPayload, Slot } from '@hod1/shared';

export type StatusTone = '' | 'ok' | 'warn' | 'bad';

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (el === null) throw new Error(`missing element #${id}`);
  return el as T;
}

/** Thin DOM helper. Everything user-controlled (names, labels) goes through textContent only. */
export class Ui {
  readonly viewport = byId<HTMLElement>('viewport');
  private readonly stats = byId<HTMLElement>('stats');
  private readonly overlay = byId<HTMLElement>('overlay');
  private readonly rosterList = byId<HTMLElement>('roster');
  private readonly rosterNote = byId<HTMLElement>('roster-note');
  private readonly logList = byId<HTMLElement>('log');
  private readonly roleBadge = byId<HTMLElement>('role-badge');
  private readonly status = byId<HTMLElement>('conn-status');

  setStatus(text: string, tone: StatusTone = ''): void {
    this.status.textContent = text;
    this.status.dataset.state = tone;
  }

  setRole(role: Role | null, slot: Slot): void {
    if (role === null) {
      this.roleBadge.hidden = true;
      return;
    }
    this.roleBadge.hidden = false;
    this.roleBadge.dataset.role = role;
    this.roleBadge.textContent =
      role === 'host' ? 'Host · Player 1' : role === 'guest' ? `Guest · Player ${slot}` : 'Spectator';
  }

  setStats(text: string | null): void {
    this.stats.hidden = text === null;
    if (text !== null) this.stats.textContent = text;
  }

  /** Replace the game surface (and any siblings) in the viewport. */
  mount(...elements: HTMLElement[]): void {
    this.viewport.replaceChildren(...elements);
  }

  setCursorHidden(hidden: boolean): void {
    this.viewport.style.cursor = hidden ? 'none' : 'default';
  }

  hideOverlay(): void {
    this.overlay.hidden = true;
    this.overlay.replaceChildren();
  }

  /** Show a centred card over the stage. The builder fills it with DOM nodes. */
  showCard(build: (card: HTMLElement) => void): void {
    const card = document.createElement('div');
    card.className = 'card';
    build(card);
    this.overlay.replaceChildren(card);
    this.overlay.hidden = false;
  }

  showMessage(title: string, lines: string[], tone: '' | 'warn' = ''): void {
    this.showCard((card) => {
      const h = document.createElement('h1');
      h.textContent = title;
      card.append(h);
      for (const line of lines) {
        const p = document.createElement('p');
        p.textContent = line;
        if (tone === 'warn') p.className = 'warnline';
        card.append(p);
      }
    });
  }

  renderRoster(roster: RosterPayload | null, selfUserId: string, note: string): void {
    this.rosterList.replaceChildren();
    for (const m of roster?.members ?? []) {
      const li = document.createElement('li');
      if (m.userId === selfUserId) li.className = 'me';
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = m.name;
      const tag = document.createElement('span');
      tag.className = 'tag';
      tag.textContent = m.role === 'host' ? 'Host · P1' : m.role === 'guest' ? `Guest · P${m.slot}` : 'Spectator';
      li.append(name, tag);
      if (m.runtimeLabel !== undefined && m.role === 'host') {
        const runtime = document.createElement('span');
        runtime.className = 'runtime';
        runtime.textContent = m.runtimeLabel;
        name.append(runtime);
      }
      this.rosterList.append(li);
    }
    this.rosterNote.textContent = note;
  }

  log(level: 'info' | 'warn' | 'error', message: string): void {
    const li = document.createElement('li');
    li.dataset.level = level;
    li.textContent = `${new Date().toLocaleTimeString()}  ${message}`;
    this.logList.prepend(li);
    while (this.logList.children.length > 60) this.logList.lastElementChild?.remove();
  }
}
