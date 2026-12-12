import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const sources = ['Vault.java', 'Json.java', 'UiText.java'].map((name) =>
  join(root, 'android', 'app', 'src', 'main', 'java', 'com', 'dsh', 'miniremote', name))
const probe = spawnSync('javac', ['-version'], { encoding: 'utf8' })

test('Vault：继承时间不成批冒充真实连通，缺失时间保持未检查', { skip: probe.error && '本机没有 javac' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'mini-vault-last-ok-'))
  try {
    const java = `
package com.dsh.miniremote;
public final class VaultLastOkTest {
  static void require(boolean value) { if (!value) throw new AssertionError(); }
  public static void main(String[] args) throws Exception {
    String json = "{\\"formatVersion\\":2,\\"activeComputerId\\":\\"computer\\",\\"computers\\":[{"
      + "\\"id\\":\\"computer\\",\\"deviceId\\":\\"device\\",\\"deviceSecret\\":\\"secret\\","
      + "\\"addresses\\":["
      + "{\\"kind\\":\\"a\\",\\"url\\":\\"http://a\\",\\"lastOkAt\\":100},"
      + "{\\"kind\\":\\"b\\",\\"url\\":\\"http://b\\",\\"lastOkAt\\":100},"
      + "{\\"kind\\":\\"c\\",\\"url\\":\\"http://c\\",\\"lastOkAt\\":200},"
      + "{\\"kind\\":\\"new\\",\\"url\\":\\"http://new\\"}]}]}";
    Vault vault = Vault.fromJson(json);
    Vault.Computer computer = vault.computers.get(0);
    require(computer.addresses.get(0).lastOkAt == 0L);
    require(computer.addresses.get(1).lastOkAt == 0L);
    require(computer.addresses.get(2).lastOkAt == 200L);
    require(computer.addresses.get(3).lastOkAt == 0L);
    require(!computer.addresses.get(3).stale(System.currentTimeMillis()));
    require(computer.addresses.get(2).stale(200L + Vault.Address.STALE_AFTER_MS + 1L));
    vault.touchAddress("computer", "http://new", 300L);
    require(computer.addresses.get(3).lastOkAt == 300L);
    Vault reread = Vault.fromJson(vault.toJson());
    require(reread.computers.get(0).addresses.get(3).lastOkAt == 300L);
    reread.touchAddress("computer", "http://a", 400L);
    reread.touchAddress("computer", "http://b", 400L);
    Vault current = Vault.fromJson(reread.toJson());
    require(current.computers.get(0).addresses.get(0).lastOkAt == 400L);
    require(current.computers.get(0).addresses.get(1).lastOkAt == 400L);
    System.out.print("ok");
  }
}`
    const testFile = join(dir, 'VaultLastOkTest.java')
    writeFileSync(testFile, java)
    const packageDir = join(dir, 'com', 'dsh', 'miniremote')
    mkdirSync(packageDir, { recursive: true })
    const localeStub = join(packageDir, 'AppLocale.java')
    writeFileSync(localeStub, 'package com.dsh.miniremote; final class AppLocale { static boolean isEnCached() { return false; } }')
    const compile = spawnSync('javac', ['-encoding', 'UTF-8', '-d', dir, ...sources, localeStub, testFile], { encoding: 'utf8' })
    assert.equal(compile.status, 0, compile.stderr || compile.stdout)
    const run = spawnSync('java', ['-cp', dir, 'com.dsh.miniremote.VaultLastOkTest'], { encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr || run.stdout)
    assert.equal(run.stdout, 'ok')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
