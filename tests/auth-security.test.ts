import assert from 'node:assert/strict'
import test from 'node:test'
import {
  assertCanUpdateUser,
  hashPassword,
  normalizeUsername,
  validatePassword,
  validateRole,
  verifyPassword
} from '../src/main/auth-security.ts'

test('username normalization trims whitespace and ignores case', () => {
  assert.equal(normalizeUsername('  Cashier_01  '), 'cashier_01')
})

test('username validation rejects invalid types, lengths, and characters', () => {
  for (const value of [null, undefined, 123, '', 'ab', 'a'.repeat(33), 'bad name', 'user@name']) {
    assert.throws(() => normalizeUsername(value))
  }
})

test('password validation accepts the supported boundary lengths', () => {
  assert.equal(validatePassword('123456'), '123456')
  assert.equal(validatePassword('x'.repeat(128)), 'x'.repeat(128))
})

test('password validation rejects values outside 6 to 128 characters', () => {
  for (const value of [null, undefined, 123, '', '12345', 'x'.repeat(129)]) {
    assert.throws(() => validatePassword(value))
  }
})

test('role validation accepts only supported roles', () => {
  for (const role of ['admin', 'manager', 'cashier']) assert.equal(validateRole(role), role)
  for (const role of ['owner', 'staff', '', null, 1]) assert.throws(() => validateRole(role))
})

test('password hashes use salted scrypt and verify only the original password', () => {
  const first = hashPassword('correct horse battery staple')
  const second = hashPassword('correct horse battery staple')
  assert.match(first, /^scrypt:[a-f0-9]{32}:[a-f0-9]{128}$/)
  assert.notEqual(first, second)
  assert.equal(verifyPassword('correct horse battery staple', first), true)
  assert.equal(verifyPassword('wrong password', first), false)
})

test('password verification safely rejects malformed stored hashes', () => {
  const validSalt = 'a'.repeat(32)
  const malformedHashes = [
    '',
    'plain-text',
    'bcrypt:salt:hash',
    'scrypt::',
    'scrypt:bad:bad',
    `scrypt:${validSalt}:short`,
    `scrypt:${validSalt}:${'a'.repeat(127)}`,
    `scrypt:${validSalt}:${'a'.repeat(129)}`,
    `scrypt:${'a'.repeat(31)}:${'a'.repeat(128)}`,
    `scrypt:${'g'.repeat(32)}:${'a'.repeat(128)}`,
    `scrypt:${validSalt}:${'g'.repeat(128)}`
  ]
  for (const value of malformedHashes) {
    assert.equal(verifyPassword('anything', value), false, `Expected malformed hash to be rejected: ${value}`)
  }
})

test('an administrator cannot disable or downgrade their own account', () => {
  assert.throws(
    () => assertCanUpdateUser({
      actorId: 1, targetId: 1, targetRole: 'admin', newRole: 'manager',
      isActive: true, activeAdminCount: 2
    }),
    /cannot disable or change the role/
  )
  assert.throws(
    () => assertCanUpdateUser({
      actorId: 1, targetId: 1, targetRole: 'admin', newRole: 'admin',
      isActive: false, activeAdminCount: 2
    }),
    /cannot disable or change the role/
  )
})

test('the last active administrator cannot be disabled or downgraded', () => {
  for (const update of [
    { newRole: 'manager' as const, isActive: true },
    { newRole: 'admin' as const, isActive: false }
  ]) {
    assert.throws(
      () => assertCanUpdateUser({
        actorId: 1, targetId: 2, targetRole: 'admin', ...update, activeAdminCount: 1
      }),
      /last active administrator/
    )
  }
})

test('an administrator can be changed when another active administrator remains', () => {
  assert.doesNotThrow(() => assertCanUpdateUser({
    actorId: 1, targetId: 2, targetRole: 'admin', newRole: 'manager',
    isActive: true, activeAdminCount: 2
  }))
})

test('non-administrator accounts can be disabled without affecting administrator count', () => {
  assert.doesNotThrow(() => assertCanUpdateUser({
    actorId: 1, targetId: 2, targetRole: 'cashier', newRole: 'cashier',
    isActive: false, activeAdminCount: 1
  }))
})
