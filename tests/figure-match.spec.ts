import { test, expect } from '@playwright/test';
import { figure } from './_helpers';

// figure() is the guard every figure check in the suite depends on; these cases are written by hand from what
// a reader means by "the figure 79%". No page fixture: no browser starts.
test.describe('figure() matches whole figures', () => {
  test('79% matches the figure inside surrounding text', () => {
    expect(figure('79%').test('rose to 79% now')).toBe(true);
  });
  test('79% does not match 179%', () => {
    expect(figure('79%').test('rose to 179% now')).toBe(false);
  });
  test('79% does not match 79.5%', () => {
    expect(figure('79%').test('rose to 79.5% now')).toBe(false);
  });
  test('79% does not match -79%', () => {
    expect(figure('79%').test('fell to -79% now')).toBe(false);
  });
  test('3 columns does not match 13 columns', () => {
    expect(figure('3 columns').test('13 columns')).toBe(false);
  });
  test('5 does not match 5.5', () => {
    expect(figure('5').test('5.5')).toBe(false);
  });
  test('5 does not match 1,500', () => {
    expect(figure('5').test('1,500')).toBe(false);
  });
  test('5 does not match 1,5', () => {
    expect(figure('5').test('1,5')).toBe(false);
  });
  test('5 does not match 0.5', () => {
    expect(figure('5').test('0.5')).toBe(false);
  });
  test('26. matches Feb 26.', () => {
    expect(figure('26.').test('Feb 26.')).toBe(true);
  });
  test('26. does not match 26.5', () => {
    expect(figure('26.').test('Feb 26.5')).toBe(false);
  });
  test('1 Turn matches after a sentence ending rows.', () => {
    expect(figure('1 Turn').test('price rows.1 Turn with a cache write')).toBe(true);
  });
  test('1 Turn matches after a comma', () => {
    expect(figure('1 Turn').test('rows,1 Turn')).toBe(true);
  });
  test('$0.065 matches inside surrounding text', () => {
    expect(figure('$0.065').test('Total $0.065 today')).toBe(true);
  });
  test('$0.065 does not match -$0.065', () => {
    expect(figure('$0.065').test('Total -$0.065 today')).toBe(false);
  });
  test('$0.065 does not match the minus sign form −$0.065', () => {
    expect(figure('$0.065').test('Total −$0.065 today')).toBe(false);
  });
  test('a b matches a and b across a line break', () => {
    expect(figure('a b').test('a\nb')).toBe(true);
  });
});
