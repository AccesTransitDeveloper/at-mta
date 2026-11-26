/**
 * TripLink gRPC-Web-text client utilities.
 *
 * TripLink's portal backend lives at api-dashboard.triplink.ai and speaks
 * gRPC-Web-text (base64-encoded framed protobuf over HTTP/1.1).
 *
 * Because we don't have the .proto files we work at the raw wire-format level:
 *  - We can encode simple field types for request messages.
 *  - We decode responses into a generic field map that we then interpret.
 */

// ─── Varint helpers ───────────────────────────────────────────────────────────

export function encodeVarint(value: bigint | number): Buffer {
  let n = BigInt(value);
  const bytes: number[] = [];
  do {
    let byte = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) byte |= 0x80;
    bytes.push(byte);
  } while (n > 0n);
  return Buffer.from(bytes);
}

/** Returns [value, bytesConsumed] */
export function readVarint(buf: Buffer, offset: number): [bigint, number] {
  let result = 0n;
  let shift = 0n;
  let i = offset;
  while (i < buf.length) {
    const byte = buf[i++];
    result |= BigInt(byte & 0x7f) << shift;
    shift += 7n;
    if ((byte & 0x80) === 0) break;
  }
  return [result, i - offset];
}

// ─── Protobuf field encoder ───────────────────────────────────────────────────

export function encodeVarintField(fieldNumber: number, value: number | bigint): Buffer {
  const tag = encodeVarint((BigInt(fieldNumber) << 3n) | 0n); // wire type 0
  const val = encodeVarint(value);
  return Buffer.concat([tag, val]);
}

export function encodeStringField(fieldNumber: number, str: string): Buffer {
  const tag = encodeVarint((BigInt(fieldNumber) << 3n) | 2n); // wire type 2
  const strBytes = Buffer.from(str, 'utf8');
  const len = encodeVarint(strBytes.length);
  return Buffer.concat([tag, len, strBytes]);
}

export function encodeBytesField(fieldNumber: number, data: Buffer): Buffer {
  const tag = encodeVarint((BigInt(fieldNumber) << 3n) | 2n);
  const len = encodeVarint(data.length);
  return Buffer.concat([tag, len, data]);
}

// ─── Raw protobuf decoder ─────────────────────────────────────────────────────

export interface RawField {
  wireType: number;
  /** varint for wireType 0 | Buffer for wireType 1/2/5 */
  value: bigint | Buffer;
}

/**
 * Decode protobuf bytes into a field-number → RawField[] map.
 * Unknown/unsupported wire types are skipped.
 */
export function decodeRawProto(bytes: Buffer): Map<number, RawField[]> {
  const fields = new Map<number, RawField[]>();
  let offset = 0;

  function push(fieldNum: number, field: RawField) {
    const arr = fields.get(fieldNum) ?? [];
    arr.push(field);
    fields.set(fieldNum, arr);
  }

  while (offset < bytes.length) {
    const [tag, tagLen] = readVarint(bytes, offset);
    offset += tagLen;

    const fieldNumber = Number(tag >> 3n);
    const wireType = Number(tag & 7n);

    try {
      if (wireType === 0) {
        const [value, len] = readVarint(bytes, offset);
        offset += len;
        push(fieldNumber, { wireType, value });
      } else if (wireType === 2) {
        const [len, lenLen] = readVarint(bytes, offset);
        offset += lenLen;
        const data = bytes.slice(offset, offset + Number(len));
        offset += Number(len);
        push(fieldNumber, { wireType, value: data });
      } else if (wireType === 1) {
        push(fieldNumber, { wireType, value: bytes.slice(offset, offset + 8) });
        offset += 8;
      } else if (wireType === 5) {
        push(fieldNumber, { wireType, value: bytes.slice(offset, offset + 4) });
        offset += 4;
      } else {
        // Unknown wire type — can't reliably continue
        break;
      }
    } catch {
      break;
    }
  }

  return fields;
}

/** Attempt to read a field as a UTF-8 string (wire type 2 only). */
export function fieldAsString(fields: Map<number, RawField[]>, fieldNum: number): string | null {
  const arr = fields.get(fieldNum);
  if (!arr || arr.length === 0) return null;
  const f = arr[0];
  if (f.wireType !== 2 || !(f.value instanceof Buffer)) return null;
  return f.value.toString('utf8');
}

export function fieldAsNumber(fields: Map<number, RawField[]>, fieldNum: number): number | null {
  const arr = fields.get(fieldNum);
  if (!arr || arr.length === 0) return null;
  const f = arr[0];
  if (f.wireType !== 0) return null;
  return Number(f.value as bigint);
}

export function fieldAsBuffer(fields: Map<number, RawField[]>, fieldNum: number): Buffer | null {
  const arr = fields.get(fieldNum);
  if (!arr || arr.length === 0) return null;
  const f = arr[0];
  if (!(f.value instanceof Buffer)) return null;
  return f.value;
}

/**
 * Read a fixed-64 field as a double (IEEE 754, little-endian).
 * TripLink encodes lat/lng as protobuf wire-type-1 (64-bit fixed) doubles.
 */
export function fieldAsDouble(fields: Map<number, RawField[]>, fieldNum: number): number | null {
  const arr = fields.get(fieldNum);
  if (!arr || arr.length === 0) return null;
  const f = arr[0];
  // wire type 1 = 64-bit → stored as 8-byte Buffer
  if (f.wireType !== 1 || !(f.value instanceof Buffer) || f.value.length < 8) return null;
  return f.value.readDoubleLE(0);
}

/** Return all instances of a length-delimited field as an array of Buffers. */
export function fieldAllBuffers(fields: Map<number, RawField[]>, fieldNum: number): Buffer[] {
  const arr = fields.get(fieldNum) ?? [];
  return arr.filter((f) => f.value instanceof Buffer).map((f) => f.value as Buffer);
}

// ─── gRPC-Web-text framing ────────────────────────────────────────────────────

/** Wrap a protobuf payload in a gRPC-Web data frame and base64-encode it. */
export function encodeGrpcWebText(protoBody: Buffer): string {
  const header = Buffer.alloc(5);
  header.writeUInt8(0x00, 0);           // no compression, not a trailer
  header.writeUInt32BE(protoBody.length, 1);
  return Buffer.concat([header, protoBody]).toString('base64');
}

export interface GrpcFrame {
  isTrailer: boolean;
  data: Buffer;
}

/**
 * Extract all complete gRPC-Web frames from an accumulated binary buffer.
 * Returns the parsed frames and any remaining (incomplete) bytes.
 */
export function extractFrames(buf: Buffer): { frames: GrpcFrame[]; remaining: Buffer } {
  const frames: GrpcFrame[] = [];
  let offset = 0;

  while (offset + 5 <= buf.length) {
    const flags = buf.readUInt8(offset);
    const msgLen = buf.readUInt32BE(offset + 1);

    if (offset + 5 + msgLen > buf.length) break; // incomplete frame

    const data = buf.slice(offset + 5, offset + 5 + msgLen);
    frames.push({ isTrailer: (flags & 0x80) !== 0, data });
    offset += 5 + msgLen;
  }

  return { frames, remaining: buf.slice(offset) };
}

// ─── HTTP helper ─────────────────────────────────────────────────────────────

export const TRIPLINK_API_BASE = 'https://api-dashboard.triplink.ai';

export function tripLinkHeaders(): Record<string, string> {
  const token = process.env['TRIPLINK_BEARER_TOKEN'];
  // TRIPLINK_FLEET_ID is the organisation/company UUID (e.g. "39de0fda-…").
  // Both `fleet_id` and `company_id` headers must be set to this value;
  // the server uses them interchangeably for authorisation on different services.
  const fleetId = process.env['TRIPLINK_FLEET_ID'] ?? '';

  if (!token) throw new Error('TRIPLINK_BEARER_TOKEN secret is not set');

  return {
    authorization: `Bearer ${token}`,
    'content-type': 'application/grpc-web-text',
    accept: 'application/grpc-web-text',
    'cache-control': 'no-store',
    fleet_id: fleetId,
    company_id: fleetId,   // required by TripsService / TripActionsService
    'x-grpc-web': '1',
    origin: 'https://portal.triplink.ai',
    referer: 'https://portal.triplink.ai/',
  };
}
