import { Bot, Context, InlineKeyboard } from 'grammy';
import { config, backupAdminId } from '../config.js';
import type { StaffMember } from '../db/staff-access.store.js';
import type { InvoiceWorkflow } from '../workflow/invoice-workflow.js';
import { escapeHtml } from './formatter.js';

/** Telegram keeps up to 100 buttons in a message; older refusals stay in the database. */
const MAX_LISTED = 40;

const personHtml = (person: Pick<StaffMember, 'userId' | 'name'>) =>
  `${escapeHtml(person.name)} · <code>${person.userId}</code>`;

function nameOf(user: NonNullable<Context['from']>): string {
  const name = [user.first_name, user.last_name].filter(Boolean).join(' ').slice(0, 60);
  return user.username ? `${name} (@${user.username})` : name;
}

/** In a group people talk to each other: the bot answers only a command meant for it. */
function addressesBot(ctx: Context): boolean {
  if (ctx.chat?.type === 'private') return Boolean(ctx.message);
  const command = ctx.message?.text?.match(/^\/\w+(?:@(\w+))?/);
  return Boolean(command && (!command[1] || command[1].toLowerCase() === ctx.me.username.toLowerCase()));
}

async function refuse(ctx: Context): Promise<void> {
  if (ctx.callbackQuery) {
    await ctx.answerCallbackQuery({
      text: 'Доступ ограничен. Чтобы попросить доступ, откройте личный чат с ботом.', show_alert: true
    });
    return;
  }
  if (!addressesBot(ctx)) return;
  const id = `Ваш ID: <code>${ctx.from!.id}</code>`;
  if (backupAdminId() === null) {
    await ctx.reply(
      `⛔ <b>Доступ не настроен.</b> Добавьте свой ID в <code>ALLOWED_USER_IDS</code> и перезапустите бота.\n\n${id}`,
      { parse_mode: 'HTML' });
    return;
  }
  const isPrivate = ctx.chat?.type === 'private';
  await ctx.reply(
    '⛔ <b>Доступ ограничен.</b> Этот бот работает в приватном режиме ресторана «Бейни».\n' +
    (isPrivate
      ? 'Если вы здесь работаете, попросите администратора открыть доступ.'
      : 'Чтобы попросить доступ, откройте личный чат с ботом.') + `\n\n${id}`,
    { parse_mode: 'HTML', reply_markup: isPrivate ? new InlineKeyboard().text('Попросить доступ', 'ask_access') : undefined });
}

async function askAccess(ctx: Context, workflow: InvoiceWorkflow, adminId: number): Promise<void> {
  const user = ctx.from!;
  const person = { userId: user.id, name: nameOf(user) };
  const state = workflow.staff.request(person.userId, person.name);
  if (state === 'new') {
    try {
      await ctx.api.sendMessage(adminId,
        `👤 <b>Просят доступ к боту</b>\n${personHtml(person)}\n\n` +
        'С доступом человек видит все накладные и создаёт черновики в iiko. ' +
        'Имя он указал сам, поэтому сверьте ID: его показывает команда /id.',
        { parse_mode: 'HTML', reply_markup: new InlineKeyboard()
          .text('Открыть доступ', `access_yes:${person.userId}`).text('Отказать', `access_no:${person.userId}`) });
    } catch (err) {
      workflow.staff.withdraw(person.userId);
      console.warn('[Bot] Заявка на доступ не дошла до администратора:', err instanceof Error ? err.message : err);
      await ctx.answerCallbackQuery({ text: 'Не удалось отправить заявку. Попробуйте позже или передайте администратору свой ID.', show_alert: true });
      return;
    }
  }
  await ctx.answerCallbackQuery({
    text: state === 'denied' ? 'Администратор закрыл вам доступ. Обратитесь к нему лично.'
      : state === 'full' ? 'Сейчас слишком много заявок. Передайте администратору свой ID.'
        : 'Заявка у администратора. Бот напишет, когда доступ откроют.',
    show_alert: true
  });
}

function accessList(workflow: InvoiceWorkflow): { text: string; keyboard: InlineKeyboard } {
  const configured = config.telegram.allowedUserIds;
  const people = workflow.staff.list().filter(person => !configured.includes(person.userId));
  const listed = people.slice(0, MAX_LISTED);
  const keyboard = new InlineKeyboard();
  const lines = ['👥 <b>Доступ к боту</b>', '', '<b>В настройках сервера</b>',
    ...configured.map((id, index) => `<code>${id}</code>${index ? '' : ' · администратор'}`)];
  for (const [status, title] of [['requested', 'Ждут решения'], ['allowed', 'Доступ открыт'], ['denied', 'Доступ закрыт']] as const) {
    const group = listed.filter(person => person.status === status);
    if (!group.length) continue;
    lines.push('', `<b>${title}</b>`, ...group.map(personHtml));
    for (const person of group) {
      const name = person.name.slice(0, 30);
      if (status !== 'allowed') keyboard.text(`Открыть: ${name}`, `access_yes:${person.userId}`);
      if (status === 'requested') keyboard.text('Отказать', `access_no:${person.userId}`);
      if (status === 'allowed') keyboard.text(`Закрыть: ${name}`, `access_off:${person.userId}`);
      keyboard.row();
    }
  }
  if (people.length > listed.length) lines.push('', `Ещё ${people.length - listed.length} не показаны.`);
  if (!people.length) lines.push('', 'Новый сотрудник пишет боту в личный чат и нажимает «Попросить доступ». Заявка придёт вам.');
  return { text: lines.join('\n'), keyboard };
}

/** Lets in only ALLOWED_USER_IDS and people the administrator (its first id) has approved. Must be registered first. */
export function registerStaffAccess(bot: Bot, workflow: InvoiceWorkflow): void {
  bot.use(async (ctx, next) => {
    if (ctx.message?.text === '/id' || ctx.message?.text === '/myid') {
      await ctx.reply(
        `🆔 <b>Ваш Telegram ID:</b> <code>${ctx.from?.id}</code>\n\n` +
        'Передайте его администратору бота. Бот отвечает только тем, кому открыт доступ.',
        { parse_mode: 'HTML' });
      return;
    }
    if (!ctx.from) return;
    const allowed = workflow.hasAccess(ctx.from.id);
    if (ctx.callbackQuery?.data === 'ask_access') {
      const adminId = backupAdminId();
      if (allowed) await ctx.answerCallbackQuery({ text: 'Доступ уже открыт. Нажмите /start.' });
      else if (adminId !== null) await askAccess(ctx, workflow, adminId);
      return;
    }
    if (!allowed) return refuse(ctx);
    await next();
  });

  bot.command('access', async ctx => {
    if (ctx.from?.id !== backupAdminId()) {
      await ctx.reply('⛔ Доступом управляет только администратор (первый ID в ALLOWED_USER_IDS).');
      return;
    }
    if (ctx.chat.type !== 'private') {
      await ctx.reply('Откройте личный чат с ботом и отправьте /access там.');
      return;
    }
    const { text, keyboard } = accessList(workflow);
    await ctx.reply(text, { parse_mode: 'HTML', reply_markup: keyboard });
  });

  bot.callbackQuery(/^access_(yes|no|off):(\d{1,15})$/, async ctx => {
    if (ctx.from.id !== backupAdminId()) {
      await ctx.answerCallbackQuery({ text: 'Доступом управляет только администратор.' });
      return;
    }
    const open = ctx.match[1] === 'yes';
    const person = workflow.staff.decide(Number(ctx.match[2]), open ? 'allowed' : 'denied');
    if (!person) {
      await ctx.answerCallbackQuery({ text: 'Такой заявки нет.' });
      return;
    }
    if (!open) workflow.editSessions.delete(person.userId);
    await ctx.answerCallbackQuery({ text: open ? 'Доступ открыт' : 'Доступ закрыт' });
    await ctx.editMessageText(`${open ? '✅ Доступ открыт' : '⛔ Доступ закрыт'}: ${personHtml(person)}\n\nВесь список: /access`, {
      parse_mode: 'HTML',
      reply_markup: new InlineKeyboard().text(open ? 'Закрыть доступ' : 'Открыть доступ', `access_${open ? 'off' : 'yes'}:${person.userId}`)
    }).catch(() => {});
    if (open) {
      await ctx.api.sendMessage(person.userId, '✅ <b>Доступ открыт.</b> Нажмите /start, чтобы начать.', { parse_mode: 'HTML' })
        .catch(() => {});
    }
  });
}
