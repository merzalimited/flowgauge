import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { figure } from './figure.mjs';

process.env.TZ = 'Europe/London';

// figure() is the guard every figure check in the suite depends on; these cases are written by hand from what
// a reader means by "the figure 79%".
describe('figure() matches whole figures', () => {
  test('79% matches the figure inside surrounding text', () => {
    assert.equal(figure('79%').test('rose to 79% now'), true);
  });
  test('79% does not match 179%', () => {
    assert.equal(figure('79%').test('rose to 179% now'), false);
  });
  test('79% does not match 79.5%', () => {
    assert.equal(figure('79%').test('rose to 79.5% now'), false);
  });
  test('79% does not match -79%', () => {
    assert.equal(figure('79%').test('fell to -79% now'), false);
  });
  test('3 columns does not match 13 columns', () => {
    assert.equal(figure('3 columns').test('13 columns'), false);
  });
  test('5 does not match 5.5', () => {
    assert.equal(figure('5').test('5.5'), false);
  });
  test('5 does not match 1,500', () => {
    assert.equal(figure('5').test('1,500'), false);
  });
  test('5 does not match 1,5', () => {
    assert.equal(figure('5').test('1,5'), false);
  });
  test('5 does not match 0.5', () => {
    assert.equal(figure('5').test('0.5'), false);
  });
  test('26. matches Feb 26.', () => {
    assert.equal(figure('26.').test('Feb 26.'), true);
  });
  test('26. does not match 26.5', () => {
    assert.equal(figure('26.').test('Feb 26.5'), false);
  });
  test('1 Turn matches after a sentence ending rows.', () => {
    assert.equal(figure('1 Turn').test('price rows.1 Turn with a cache write'), true);
  });
  test('1 Turn matches after a comma', () => {
    assert.equal(figure('1 Turn').test('rows,1 Turn'), true);
  });
  test('$0.065 matches inside surrounding text', () => {
    assert.equal(figure('$0.065').test('Total $0.065 today'), true);
  });
  test('$0.065 does not match -$0.065', () => {
    assert.equal(figure('$0.065').test('Total -$0.065 today'), false);
  });
  test('$0.065 does not match the minus sign form −$0.065', () => {
    assert.equal(figure('$0.065').test('Total −$0.065 today'), false);
  });
  test('a b matches a and b across a line break', () => {
    assert.equal(figure('a b').test('a\nb'), true);
  });
});
