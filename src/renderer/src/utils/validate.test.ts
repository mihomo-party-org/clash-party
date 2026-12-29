import { describe, expect, it } from 'vitest'
import {
  dscpValidator,
  geoipValidator,
  geositeValidator,
  portRangeValidator,
  uidValidator
} from './validate'

describe('rule payload validators', () => {
  it.each([
    ['GEOSITE', geositeValidator, ['youtube', 'geolocation-!cn', 'google@cn', '!cn', 'apple@!cn']],
    ['GEOIP', geoipValidator, ['CN', 'private', '!cn']],
    ['port', portRangeValidator, ['0', '80', '8000-9000', '80/443', '80/443/8000-9000']],
    ['DSCP', dscpValidator, ['4', '0/63', '4/8-15']],
    ['UID', uidValidator, ['1001', '0/1000-2000', '100000']]
  ])('accepts %s values that the core accepts', (_name, validate, values) => {
    expect(values.filter((value) => !validate(value))).toEqual([])
  })

  it.each([
    ['GEOSITE', geositeValidator, ['', '!', '@cn', 'google@', 'google,cn', 'google cn']],
    ['GEOIP', geoipValidator, ['', '!', 'cn,us', 'google@cn']],
    ['port', portRangeValidator, ['', '65536', '9000-8000', '80/', '80,443', '1-2-3']],
    ['DSCP', dscpValidator, ['', '64', '8-4', '4/64', '-1']],
    ['UID', uidValidator, ['', '-1', 'root', '4294967296']]
  ])('rejects malformed %s values', (_name, validate, values) => {
    expect(values.filter((value) => validate(value))).toEqual([])
  })
})
