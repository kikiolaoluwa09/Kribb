import path from 'node:path';
import { ESLintUtils } from '@typescript-eslint/utils';

const ARITHMETIC = new Set(['+', '-', '*', '/', '%', '**', '+=', '-=', '*=', '/=', '%=', '**=']);

/** Money is only added, split or rounded by platform/money. Needs type information, so aliases are caught too. */
const noRawMoneyMath = {
  meta: { type: 'problem', schema: [], messages: { math: 'Use the helpers in platform/money for arithmetic on Kobo or Bps.', raw: 'Work this out with platform/money instead of raw number arithmetic.', fraction: 'Money and rates are whole kobo and whole basis points.' } },
  create(context) {
    const services = ESLintUtils.getParserServices(context);
    const isMoney = (node) => {
      const type = services.getTypeAtLocation(node);
      return (type.isUnion() ? type.types : [type]).some((t) => t.getProperty('__kobo') || t.getProperty('__bps'));
    };
    const flag = (node, ...operands) => { if (operands.some(isMoney)) context.report({ node, messageId: 'math' }); };
    return {
      BinaryExpression(n) { if (ARITHMETIC.has(n.operator)) flag(n, n.left, n.right); },
      AssignmentExpression(n) { if (ARITHMETIC.has(n.operator)) flag(n, n.left, n.right); },
      UpdateExpression(n) { flag(n, n.argument); },
      UnaryExpression(n) { if (n.operator === '-' || n.operator === '+') flag(n, n.argument); },
      CallExpression(n) {
        if (n.callee.type === 'MemberExpression' && n.callee.object.type === 'Identifier' && n.callee.object.name === 'Math') flag(n, ...n.arguments.filter((a) => a.type !== 'SpreadElement'));
        if (n.callee.type === 'Identifier' && ['kobo', 'bps', 'naira'].includes(n.callee.name)) {
          for (const a of n.arguments) {
            if (a.type === 'BinaryExpression' && ARITHMETIC.has(a.operator)) context.report({ node: a, messageId: 'raw' });
            if (a.type === 'Literal' && typeof a.value === 'number' && !Number.isInteger(a.value)) context.report({ node: a, messageId: 'fraction' });
          }
        }
      },
    };
  },
};

/** src/modules/a may not import src/modules/b. Modules meet in src/contracts and through events. */
const moduleBoundaries = {
  meta: { type: 'problem', schema: [], messages: { cross: 'Modules use each other only through src/contracts and domain events.' } },
  create(context) {
    const moduleOf = (file) => /[\\/]src[\\/]modules[\\/]([^\\/]+)[\\/]/.exec(file)?.[1];
    const own = moduleOf(context.filename);
    return {
      ImportDeclaration(n) {
        if (!own || !n.source.value.startsWith('.')) return;
        const other = moduleOf(path.resolve(path.dirname(context.filename), n.source.value));
        if (other && other !== own) context.report({ node: n, messageId: 'cross' });
      },
    };
  },
};

export default { rules: { 'no-raw-money-math': noRawMoneyMath, 'module-boundaries': moduleBoundaries } };
