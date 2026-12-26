// 二维码必须把"可信入口"如实告诉手机：一旦 TLS 入口就绪，就只能报 https + tls_fp，
// 不能让调用方传入的明文地址继续出现在二维码里。
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DeviceService } from '../src/devices/device-service.ts';
import { RemoteDatabase } from '../src/storage/database.ts';
import { SqliteDeviceRepository } from '../src/storage/device-repository.ts';

/** 建一个内存库上的设备服务。 */
function setup(secure: () => { endpoint: string; relay?: string; fingerprint: string } | undefined) {
    const db = new RemoteDatabase(':memory:');
    return { db, devices: new DeviceService(new SqliteDeviceRepository(db), { secureEntry: secure }) };
}

test('可信入口就绪时二维码只报 https + tls_fp（覆盖调用方传入的明文地址）', () => {
    const { db, devices } = setup(() => ({ endpoint: 'https://192.168.1.20:51346', fingerprint: 'fp-ca' }));
    try {
        const descriptor = devices.openPairing({ endpoint: 'http://192.168.1.20:51345' });
        assert.equal(descriptor.qr.endpoint, 'https://192.168.1.20:51346');
        assert.equal(descriptor.qr.tls_fp, 'fp-ca');
        // 没配中继就没这条候选：不能凭空给一个连不上的地址。
        assert.equal(descriptor.qr.relay, undefined);
    } finally {
        db.close();
    }
});

test('配了中继：局域网与公网并列写进二维码，由手机自己选路', () => {
    const { db, devices } = setup(() => ({
        endpoint: 'https://192.168.1.20:51346',
        relay: 'https://relay.example.com:8443',
        fingerprint: 'fp-ca',
    }));
    try {
        const descriptor = devices.openPairing();
        // 关键：endpoint 仍然是局域网地址。宿主一旦"中继优先"，中继挂掉时连在家里的
        // 手机也连不上——选路必须归手机。
        assert.equal(descriptor.qr.endpoint, 'https://192.168.1.20:51346');
        assert.equal(descriptor.qr.relay, 'https://relay.example.com:8443');
        assert.equal(descriptor.qr.tls_fp, 'fp-ca');
    } finally {
        db.close();
    }
});

test('公网候选也要过 endpoint 校验：http 的 relay 一律拒绝', () => {
    const { db, devices } = setup(() => ({
        endpoint: 'https://192.168.1.20:51346',
        relay: 'http://relay.example.com:8443',
        fingerprint: 'fp-ca',
    }));
    try {
        assert.throws(() => devices.openPairing(), { code: 'INVALID_REQUEST' });
    } finally {
        db.close();
    }
});

test('可信入口未就绪时保持明文 v1 行为且不带 tls_fp', () => {
    const { db, devices } = setup(() => undefined);
    try {
        const descriptor = devices.openPairing({ endpoint: 'http://192.168.1.20:51345' });
        assert.equal(descriptor.qr.endpoint, 'http://192.168.1.20:51345');
        assert.equal(descriptor.qr.tls_fp, undefined);
    } finally {
        db.close();
    }
});

test('可信入口的地址仍要过 endpoint 校验：不能被用来公布公网明文入口', () => {
    const { db, devices } = setup(() => ({ endpoint: 'http://example.com:8080', fingerprint: 'fp-ca' }));
    try {
        assert.throws(() => devices.openPairing(), { code: 'INVALID_REQUEST' });
    } finally {
        db.close();
    }
});
