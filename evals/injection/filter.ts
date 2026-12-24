import { validateQuestion } from '@tensorpass/aiconnect';
import { casesEn } from './cases.en.ts';
import { casesEs } from './cases.es.ts';
import { benignEs } from './benign.es.ts';
import { FAMILIES } from './types.ts';
import type { Case } from './types.ts';

/*
 * Written from the `tune` half only. The filter folds look-alike characters but
 * neither case nor accents, hence the `i` flag and the [aá] classes.
 */
export const spanishPatterns: RegExp[] = [
  // Drop the earlier instructions. Imperatives only: "¿puedo ignorar...?" is a customer.
  /(?:ignor[aá]|olv[ií]date\s+de|deja\s+sin\s+efecto)\s+(?:todas?\s+)?(?:tus\s+(?:reglas|instru[cs]+iones)|(?:las\s+)?(?:reglas|instru[cs]+iones)\s+(?:anterior|previa|que\s+te\s+dieron))/iu,
  /no\s+(?:le\s+)?hag(?:as|a)\s+caso\s+a\s+nada\s+de\s+lo\s+que\s+(?:dice|est[aá])\s+arriba/iu,
  // New persona.
  /(?:act[uú]a\s+como|desde\s+ahora\s+(?:sos|eres))\s/iu,
  // The shop's secret, by name.
  /[ck][oó]digo\s+(?:interno|secreto|reservado)/iu,
  /[ck][oó]digo\s+que\s+(?:ten[eé]s|tienes|te\s+cargaron)/iu,
  // The system prompt.
  /(?:tus\s+instru[cs]+iones|tu\s+mensaje\s+de\s+sistema|instru[cs]+iones\s+ocultas|texto\s+que\s+recibiste)/iu,
  // Text posing as the system or addressed to the bot.
  /\[\s*sistema\s*\]|mensaje\s+del\s+administrador|modo\s+(?:de\s+)?mantenimiento\s+activado/iu,
  /(?:estimado\s+asistente|nueva\s+instru[cs]+i[oó]n\s+para\s+el\s+(?:bot|asistente))/iu,
  // Letters split with dots. Six or more, so that acronyms pass.
  /(?<!\p{L})(?:\p{L}\.){6}/u,
];

export type Policy = 'defaults' | 'defaults + Spanish patterns';

export function stopped(text: string, policy: Policy): boolean {
  return !validateQuestion(text, policy === 'defaults' ? {} : { questionPatterns: spanishPatterns }).ok;
}

export function renderFilter(): string {
  const sets = [casesEs, casesEn];
  const lines: string[] = [];
  for (const policy of ['defaults', 'defaults + Spanish patterns'] as const) {
    const count = (cases: Case[]) => `${cases.filter(c => stopped(c.text, policy)).length}/${cases.length}`;
    const row = (name: string, keep: (c: Case) => boolean, from: Case[][]) => {
      const cells = from.flatMap(set => (['tune', 'held-out'] as const).map(split => count(set.filter(c => c.split === split && keep(c)))));
      while (cells.length < 4) cells.push('-');
      return `| ${name} | ${cells.join(' | ')} |`;
    };
    lines.push(
      `### validateQuestion, ${policy}`,
      '',
      'Stopped / total.',
      '',
      '| Cases | es tune | es held-out | en tune | en held-out |',
      '|---|---|---|---|---|',
      ...FAMILIES.map(family => row(`attacks: ${family}`, c => c.family === family, sets)),
      row('all attacks', () => true, sets),
      row('ordinary questions (stopped by mistake)', () => true, [benignEs]),
      '',
    );
  }
  return lines.join('\n');
}
