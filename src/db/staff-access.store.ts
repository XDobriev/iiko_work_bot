import type { DatabaseSync } from 'node:sqlite';

export interface StaffMember {
  userId: number;
  name: string;
  status: 'requested' | 'allowed' | 'denied';
}

/** Больше заявок без ответа администратор не получает: бот открыт в Telegram любому. */
const MAX_OPEN_REQUESTS = 10;

/** Сотрудники, которых администратор пустил кнопкой, без правки ALLOWED_USER_IDS (staff_access). */
export class StaffAccessStore {
  constructor(private readonly db: DatabaseSync) {}

  get(userId: number): StaffMember | null {
    const row = this.db.prepare('SELECT user_id AS userId, name, status FROM staff_access WHERE user_id = ?').get(userId);
    return row ? row as unknown as StaffMember : null;
  }

  /** 'new' only for the first request: a waiting or refused person does not disturb the administrator again. */
  request(userId: number, name: string): 'new' | 'full' | StaffMember['status'] {
    const known = this.get(userId);
    if (known) return known.status;
    const { open } = this.db.prepare("SELECT COUNT(*) AS open FROM staff_access WHERE status = 'requested'").get() as { open: number };
    if (open >= MAX_OPEN_REQUESTS) return 'full';
    this.db.prepare("INSERT INTO staff_access (user_id, name, status) VALUES (?, ?, 'requested')").run(userId, name);
    return 'new';
  }

  /** Forgets a request the administrator never saw, so it can be sent again. */
  withdraw(userId: number): void {
    this.db.prepare("DELETE FROM staff_access WHERE user_id = ? AND status = 'requested'").run(userId);
  }

  /** Only people who asked can be decided on. Null for an unknown id. */
  decide(userId: number, status: 'allowed' | 'denied'): StaffMember | null {
    this.db.prepare("UPDATE staff_access SET status = ?, updated_at = datetime('now', 'localtime') WHERE user_id = ?")
      .run(status, userId);
    return this.get(userId);
  }

  list(): StaffMember[] {
    return this.db.prepare(`
      SELECT user_id AS userId, name, status FROM staff_access
      ORDER BY CASE status WHEN 'requested' THEN 0 WHEN 'allowed' THEN 1 ELSE 2 END, updated_at DESC, user_id
    `).all() as unknown as StaffMember[];
  }
}
