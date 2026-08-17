const assert = require('assert');
const { readFileSync } = require('fs');
const path = require('path');

const css = readFileSync(path.join(__dirname, '..', 'media', 'fitsFile.css'), 'utf8');

assertRuleContains('.data-table', 'border-collapse', 'separate');
assertRuleContains('.data-table', 'border-spacing', '0');
assertRuleDoesNotContain('.data-table thead', 'position', 'sticky');
assertRuleContains('.data-table th', 'position', 'sticky');
assertRuleContains('.data-table th', 'top', '0');
assertRuleContains('.data-table th', 'z-index', '2');
assertRuleDoesNotDeclare('.table-sort-button:hover', 'color');
assertRuleDoesNotDeclare('.table-sort-button:hover', 'box-shadow');
assertHiddenBeatsImportantDisplayRules();

/**
 * `.hidden` is a single class, so it ties on specificity with every other single-class rule and
 * source order decides. Several toolbar rules declare `display: ... !important`; while `.hidden`
 * sat above them, adding the class did nothing and the Bayer, colormap and Invert controls
 * stayed on screen regardless of what the JS asked for.
 */
function assertHiddenBeatsImportantDisplayRules() {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const hiddenIndex = stripped.indexOf('.hidden {');
  assert(hiddenIndex >= 0, 'expected a .hidden rule');

  const competing = [];
  const rulePattern = /([^{}]+)\{([^{}]*)\}/g;
  let match = rulePattern.exec(stripped);
  while (match) {
    const selector = match[1].trim();
    if (selector !== '.hidden' && /display\s*:[^;]*!important/.test(match[2])) {
      competing.push({ selector, index: match.index });
    }
    match = rulePattern.exec(stripped);
  }

  assert(competing.length > 0, 'expected at least one competing !important display rule');
  for (const rule of competing) {
    assert(
      rule.index < hiddenIndex,
      `${rule.selector} declares display !important after .hidden, so .hidden cannot win`
    );
  }
}

function assertRuleContains(selector, property, expectedValue) {
  const rule = findRule(selector);
  assert(
    rule && hasDeclaration(rule, property, expectedValue),
    `Expected ${selector} to include ${property}: ${expectedValue}`
  );
}

function assertRuleDoesNotContain(selector, property, expectedValue) {
  const rule = findRule(selector);
  assert(
    !rule || !hasDeclaration(rule, property, expectedValue),
    `Expected ${selector} not to include ${property}: ${expectedValue}`
  );
}

function assertRuleDoesNotDeclare(selector, property) {
  const rule = findRule(selector);
  assert(
    !rule || !hasProperty(rule, property),
    `Expected ${selector} not to declare ${property}`
  );
}

function findRule(selector) {
  const escapedSelector = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`${escapedSelector}\\s*\\{([^}]*)\\}`, 'gm');
  const matches = Array.from(css.matchAll(pattern));
  return matches[matches.length - 1]?.[1] || '';
}

function hasDeclaration(rule, property, expectedValue) {
  return rule
    .split(';')
    .map((line) => line.trim().replace(/\s+/g, ' '))
    .some((line) => line === `${property}: ${expectedValue}`);
}

function hasProperty(rule, property) {
  return rule
    .split(';')
    .map((line) => line.trim().replace(/\s+/g, ' '))
    .some((line) => line.startsWith(`${property}:`));
}
