/*
 * Echelon/QZ frame codec for the browser: a direct port of protocol.py.
 *
 * Attribution from upstream (QZ):
 *   "The challenge/response algorithm was discovered and documented by
 *    Christian Emerson (@christianbemerson)."
 * Source: qdomyos-zwift/src/devices/echelonconnectsport/echelonunlock.cpp
 *
 * Keep this in step with protocol.py — tests/test_webbt_parity.py fails when
 * the Python and JavaScript implementations disagree.
 */
(function (root) {
  'use strict';

  const SERVICE_UUID = '0bf669f1-45f2-11e7-9598-0800200c9a66';
  const WRITE_UUID = '0bf669f2-45f2-11e7-9598-0800200c9a66';
  const NOTIFY_UUIDS = [
    '0bf669f3-45f2-11e7-9598-0800200c9a66',
    '0bf669f4-45f2-11e7-9598-0800200c9a66',
  ];
  // The bike advertises 0bf669f0-…, while the GATT service is 0bf669f1-…;
  // only the leading part is shared, so filter on the prefix.
  const ADVERTISED_UUID_PREFIX = '0bf669f';
  // Same base UUID as the service, with the 0bf669f0-… advertised form. Used as
  // a device filter so the picker only offers Echelon bikes.
  const ADVERTISED_SERVICE_UUID = '0bf669f0-45f2-11e7-9598-0800200c9a66';

  function toHex(bytes) {
    return bytes.map((byte) => (byte & 0xFF).toString(16).padStart(2, '0')).join(' ');
  }

  /** Parse the leading decimal digits of the bytes' lowercase hex representation. */
  function decimalPrefix(bytes) {
    const hex = bytes.map((byte) => (byte & 0xFF).toString(16).padStart(2, '0')).join('');
    let digits = '';
    for (const char of hex) {
      if (char < '0' || char > '9') break;
      digits += char;
    }
    if (!digits) throw new Error('challenge contains a byte pair with no decimal prefix');
    return parseInt(digits, 10);
  }

  /** Port of QZ's responseForChallenge; throws for invalid challenges. */
  function responseForChallenge(challenge) {
    if (challenge.length !== 8) throw new Error(`expected 8-byte challenge, got ${challenge.length}`);
    if (challenge[0] !== 0xF0 || challenge[1] !== 0xE0) {
      throw new Error('invalid challenge prefix; expected F0 E0');
    }
    const a = decimalPrefix([challenge[4], challenge[2]]);
    const b = decimalPrefix([challenge[3], challenge[5]]);
    const c = decimalPrefix([challenge[6]]);
    if (c === 0) throw new Error('challenge divisor is zero');
    const value = (a * b) % c;
    if (!(value >= 0 && value <= 99)) throw new Error(`auth value outside 0..99: ${value}`);

    const response = [0xF0, 0xE0, 0x00, 0x00, 0x00, 0x00, 0x00];
    response[4] = ((Math.floor(value / 10)) << 4) | (value % 10);
    response.push(response.reduce((sum, byte) => sum + byte, 0) & 0xFF);
    return response;
  }

  function activationCommand() {
    return [0xF0, 0xB0, 0x01, 0x01, 0xA2];
  }

  /** QZ's periodic F0 A0 poll, sent every 2 seconds to keep the bike alive. */
  function pollCommand(counter) {
    const frame = [0xF0, 0xA0, 0x01, counter & 0xFF, 0x00];
    frame[4] = frame.slice(0, 4).reduce((sum, byte) => sum + byte, 0) & 0xFF;
    return frame;
  }

  /** QZ's pre-activation init sequence, minus the trailing activation frame. */
  function initFrames() {
    const init1 = [0xF0, 0xA1, 0x00, 0x91];
    const init2 = [0xF0, 0xA3, 0x00, 0x93];
    return [init1, init1, init1, init1, init2, init1];
  }

  /**
   * Decode only the values the bike itself reports. Speed and power stay
   * derived values on the dashboard side.
   */
  function decodeTelemetry(frame) {
    if (frame.length === 5 && frame[0] === 0xF0 && frame[1] === 0xD2) {
      return { resistance: frame[3] };
    }
    if (frame.length === 13) {
      return {
        elapsed_seconds: (frame[3] << 8) | frame[4],
        distance_km: Math.round((((frame[7] << 8) | frame[8]) / 100) * 100) / 100,
        cadence_rpm: frame[10],
      };
    }
    return null;
  }

  const api = {
    SERVICE_UUID,
    WRITE_UUID,
    NOTIFY_UUIDS,
    ADVERTISED_UUID_PREFIX,
    ADVERTISED_SERVICE_UUID,
    toHex,
    decimalPrefix,
    responseForChallenge,
    activationCommand,
    pollCommand,
    initFrames,
    decodeTelemetry,
  };

  root.EchelonProtocol = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis === 'object' ? globalThis : this);
