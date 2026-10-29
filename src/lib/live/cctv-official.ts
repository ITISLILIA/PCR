import { randomBytes, randomUUID } from 'node:crypto';
import { fetchUpstream, getCache, setCache } from '../fetch-utils';

/**
 * 央视频（CCTV 官方）直播接口接入。
 *
 * 接口：GET https://bkliveinfo.ysp.cctv.cn/?<query>，服务端需带 `User-Agent: qqlive`。
 * cKey 为客户端指纹票据（TEA 加密包体），匿名（无登录态）即可取公开频道的直播地址。
 * 实现参考开源项目 akiralereal/iptv（MIT）的逆向结果并用 Node crypto 重写。
 *
 * 频道可用性实测（2026-10-29，本仓库出口；iretcode=0 且 m3u8 清单含分片视为可用）：
 * - 匿名可用：cctv1 cctv2 cctv4 cctv6 cctv7 cctv8 cctv9 cctv10 cctv11 cctv12 cctv13
 *   cctv14 cctv15 cctv17 cctv4k cctv8k（cctv4k 另支持 uhd 档）+ 3 个剧场频道
 *   （cctvfyjc/cctvdyjc/cctvhjjc，仅 shd 档）+ 30 个省卫视 + CGTN 系 6 频道 +
 *   CETV1 + 国学频道 + 新疆卫视。
 * - 版权限制（iretcode=5「因版权原因不能播放该场直播」，实测如实标注、不造假）：
 *   cctv3 cctv5 cctv5p cctv16 cctv164k（综艺/体育赛事类频道在本出口地区被版权拦；
 *   部署在可播地区的实例上同一代码会自动变为可用，故保留注册、status 标 geo）。
 * - 需登录（iretcode=25「无登录信息」，匿名拿不到，不收录）：世界地理/风云音乐/
 *   兵器科技/风云足球/高尔夫·网球/女性时尚/央视文化精品/央视台球/电视指南/卫生健康。
 *
 * m3u8 实测：可用频道返回 master 清单（#EXT-X-STREAM-INF 多分辨率变体）→ 子清单
 * 3 分片、约 4~7 秒/片；清单域名 outlivecloud-cdn / mobileliveali-cdn.ysp.cctv.cn
 * 直连 200，无需 Referer。票据 TTL 实测较长（vkey_renew_interval≈4 小时），模块级
 * 缓存 5 分钟，够换台频度且不打爆官方接口。
 */

// —— cKey 票据（Tencent TEA 八字节反馈模式封装） ——

const PLATFORM = 4330403;
const APP_VERSION = 'V8.22.1035.3031';
const CKEY_TEA_KEY = Buffer.from('59b2f7cf725ef43c34fdd7c123411ed3', 'hex');
const GUARD_TEA_KEY = Buffer.from('110DBEC10C23E7D2E56A1CAD6914EF1B', 'hex');
const CKEY_XOR = Buffer.from([0x84, 0x2e, 0xed, 0x08, 0xf0, 0x66, 0xe6, 0xea, 0x48, 0xb4, 0xca, 0xa9, 0x91, 0xed, 0x6f, 0xf3]);
const GUARD_XOR = Buffer.from([0xb3, 0xc9, 0x53, 0xa0, 0x69, 0x13, 0xad, 0x4d]);

function u32(value: number): number {
  return value >>> 0;
}

function teaEncryptBlock(block: Buffer, key: Buffer): Buffer {
  let y = block.readUInt32BE(0);
  let z = block.readUInt32BE(4);
  const k = [0, 4, 8, 12].map((o) => key.readUInt32BE(o));
  let sum = 0;
  for (let i = 0; i < 16; i++) {
    sum = u32(sum + 0x9e3779b9);
    y = u32(y + u32(u32((z << 4) + k[0]) ^ u32(z + sum) ^ u32((z >>> 5) + k[1])));
    z = u32(z + u32(u32((y << 4) + k[2]) ^ u32(y + sum) ^ u32((y >>> 5) + k[3])));
  }
  const out = Buffer.allocUnsafe(8);
  out.writeUInt32BE(y, 0);
  out.writeUInt32BE(z, 4);
  return out;
}

function checksum(buffer: Buffer): number {
  let value = 0;
  for (const byte of buffer) value = (Math.imul(0x83, value) + byte) & 0x7fffffff;
  return value >>> 0;
}

/** Tencent/QQ TEA 的八字节反馈模式封装 */
function encryptTeaPacket(input: Buffer, key: Buffer, random: (n: number) => Buffer): Buffer {
  const padLength = (8 - ((input.length + 10) % 8)) % 8;
  const plain = Buffer.concat([
    Buffer.from([(random(1)[0] & 0xf8) | padLength]),
    random(padLength),
    random(2),
    input,
    Buffer.alloc(7),
  ]);
  const output: Buffer[] = [];
  let previousPlain = Buffer.alloc(8);
  let previousCipher = Buffer.alloc(8);
  for (let offset = 0; offset < plain.length; offset += 8) {
    const source = Buffer.from(plain.subarray(offset, offset + 8));
    const mixed = Buffer.allocUnsafe(8);
    for (let i = 0; i < 8; i++) mixed[i] = source[i] ^ previousCipher[i];
    const encrypted = teaEncryptBlock(mixed, key);
    const cipher = Buffer.allocUnsafe(8);
    for (let i = 0; i < 8; i++) cipher[i] = encrypted[i] ^ previousPlain[i];
    output.push(cipher);
    previousPlain = mixed;
    previousCipher = cipher;
  }
  return Buffer.concat(output);
}

function lengthPrefixed(value: string | Buffer): Buffer {
  const data = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8');
  const size = Buffer.allocUnsafe(2);
  size.writeUInt16BE(data.length);
  return Buffer.concat([size, data]);
}

function uint32(value: number): Buffer {
  const out = Buffer.allocUnsafe(4);
  out.writeUInt32BE(value >>> 0);
  return out;
}

function guardTail(value: string): string {
  return value.length >= 5 ? value.slice(-5) : '';
}

function createGuard(timestamp: number, guid: string, random: (n: number) => Buffer): Buffer {
  const body = Buffer.concat([
    uint32(timestamp),
    lengthPrefixed(guardTail(guid)),
    lengthPrefixed(guardTail('null')),
    lengthPrefixed(guardTail('null')),
    lengthPrefixed('-1'),
  ]);
  const plain = Buffer.concat([lengthPrefixed(body)]);
  const encrypted = Buffer.concat([encryptTeaPacket(plain, GUARD_TEA_KEY, random), uint32(checksum(plain))]);
  for (let i = 0; i < encrypted.length; i++) encrypted[i] ^= GUARD_XOR[i & 7];
  return encrypted;
}

function buildPacket(args: { channelId: string; timestamp: number; guid: string; guard: Buffer; uid: string }): Buffer {
  const { channelId, timestamp, guid, guard, uid } = args;
  const body = Buffer.concat([
    Buffer.from('0000004200000004000004d2', 'hex'),
    uint32(PLATFORM),
    uint32(0),
    uint32(timestamp),
    lengthPrefixed('dcgh'),
    lengthPrefixed('_zj1A5Gh6QYcxWjIUGos2w=='),
    lengthPrefixed(APP_VERSION),
    lengthPrefixed(channelId),
    lengthPrefixed(guid),
    uint32(1),
    uint32(1),
    lengthPrefixed(uid),
    lengthPrefixed('nil'),
    lengthPrefixed('57eab0c4-2c58-44c6-8ae9-dd2757525dc5'),
    lengthPrefixed('nil'),
    lengthPrefixed('v0.1.000'),
    lengthPrefixed('com.cctv.yangshipin.app.iphone'),
    lengthPrefixed(String(PLATFORM)),
    lengthPrefixed('ex_json_bus'),
    lengthPrefixed('ex_json_vs'),
    lengthPrefixed(guard),
  ]);
  const packet = Buffer.allocUnsafe(body.length + 2);
  packet.writeUInt16BE(body.length, 0);
  body.copy(packet, 2);
  packet.writeUInt32BE(checksum(packet), 18);
  return packet;
}

function customBase64(buffer: Buffer): string {
  return buffer.toString('base64').replace(/\+/g, '_').replace(/\//g, '-').replace(/=+$/g, '');
}

/** 生成 cKey 票据（channelId 为央视频 cnlid；guid/random 可注入以便测试） */
export function createCKey(
  channelId: string,
  options: { now?: number; guid?: string; random?: (n: number) => Buffer } = {}
): { cKey: string; guid: string; timestamp: number; flowId: string } {
  const timestamp = Math.floor(Number(options.now ?? Date.now()) / 1000);
  const guid = options.guid || randomBytes(16).toString('hex');
  const random = options.random ?? randomBytes;
  const guard = createGuard(timestamp, guid, random);
  const uid = randomBytes(4).toString('hex').toUpperCase();
  const packet = buildPacket({ channelId: String(channelId), timestamp, guid, guard, uid });
  const encrypted = Buffer.concat([encryptTeaPacket(packet, CKEY_TEA_KEY, random), uint32(checksum(packet))]);
  for (let i = 0; i < encrypted.length; i++) encrypted[i] ^= CKEY_XOR[i & 15];
  return {
    cKey: `--01${customBase64(encrypted)}`,
    guid,
    timestamp,
    flowId: `${randomUUID().toUpperCase()}_${PLATFORM}`,
  };
}

// —— 频道注册表 ——

/** 接口清晰度档位：uhd=4K / fhd≈1080P / shd≈720P / hd≈540P / sd≈360P */
export type CctvDefn = 'fhd' | 'shd' | 'hd' | 'sd' | 'uhd';

/** 展示用分辨率标签 */
export type CctvQualityLabel = '4K' | '1080P' | '720P' | '540P' | '360P';

export const DEFN_LABEL: Record<CctvDefn, CctvQualityLabel> = {
  uhd: '4K',
  fhd: '1080P',
  shd: '720P',
  hd: '540P',
  sd: '360P',
};

/** 单个官方频道的静态注册信息 */
export interface CctvChannelDef {
  id: string;
  /** cleanName（如「CCTV-1 综合」） */
  name: string;
  /** 央视频 cnlid */
  channelId: string;
  /** 央视频 livepid */
  livePid: string;
  /** 接口唯一接受的默认档位（档位报错回 iretcode=25，不会自动降级） */
  defn: CctvDefn;
  /** 实测频道状态：ok=匿名可播；geo=版权地区限制（iretcode=5）；auth=需登录（iretcode=25） */
  status: 'ok' | 'geo' | 'auth';
  /** 默认档位之外实测可用的追加档位（如 cctv4k 的 uhd） */
  extraDefns: CctvDefn[];
  logo?: string;
}

interface RawChannelDef {
  id: string;
  name: string;
  channelId: string;
  livePid: string;
  defn?: CctvDefn;
  status?: 'ok' | 'geo' | 'auth';
  extraDefns?: CctvDefn[];
}

/** 央视频官方台标（resources.yangshipin.cn 内容寻址 PNG，144×72） */
const LOGO_BASE = 'https://resources.yangshipin.cn/assets/oms/image/';
const LOGOS: Record<string, string> = {
  '600001859': '202306/d57905b93540bd15f0c48230dbbbff7ee0d645ff539e38866e2d15c8b9f7dfcd',
  '600001800': '202306/20115388de0207131af17eac86c33049b95d69eaff064e55653a1b941810a006',
  '600001801': '202306/7b7a65c712450da3deb6ca66fbacf4f9aee00d3f20bd80eafb5ada01ec63eb3a',
  '600001814': '202306/f357e58fdbcc076a3d65e1f958c942b2e14f14342c60736ceed98b092d35356a',
  '600001818': '202306/0a6a7138952675983a3d854df7688557b286d59aa06166edae51506f9204d655',
  '600001817': '202306/649ad76a90bfef55b05db9fe52e006487280f619089099d5dc971e387fc6eff0',
  '600108442': '202306/741515efda91f03f455df8a7da4ee11fa9329139c276435cf0a9e2af398d5bf2',
  '600004092': '202306/b29af94e295ebdf646cefb68122c429b9cd921f498ca20d2d8070252536f9ff9',
  '600001803': '202306/ad51de94426a0ba039e6dd6a8534ea98ecc813a6176bde87b4f18cc34d6d7590',
  '600004078': '202306/2ed1b4deeca179d5db806bb941790f82eb92a1b7299c1c38fe027f95a5caee5e',
  '600001805': '202306/aa6157ec65188cd41826e5a2f088c3d6d153205f5f6428258d12c59999e221aa',
  '600001806': '202306/ed12ed7c7a1034dae4350011fe039284c5d5a836506b28c9e32e3c75299625c0',
  '600001807': '202306/484083cffaa40df7e659565e8cb4d1cc740158a185512114167aa21fa0c59240',
  '600001811': '202306/266da7b43c03e2312186b4a999e0f060e8f15b10d2cc2c9aa32171819254cf1a',
  '600001809': '202306/af6b603896938dc346fbb16abfc63c12cba54b0ec9d18770a15d347d115f12d5',
  '600001815': '202306/2ceee92188ef684efe0d8b90839c4f3ad450d179dc64d59beff417059453af47',
  '600098637': '202306/53793fa7bacd3a93ff6dc5d2758418985e1f952a316c335d663b572d8bdcd74d',
  '600099502': '202306/53793fa7bacd3a93ff6dc5d2758418985e1f952a316c335d663b572d8bdcd74d',
  '600001810': '202306/ddef563072f8bad2bea5b9e52674cb7b4ed50efb20c26e61994dfbdf05c1e3c0',
  '600002264': '202306/3e9d06fd7244d950df5838750f1c6ac3456e172b51caca2c16d2282125b111e8',
  '600156816': '202503/df543dd2e337be8bf6aa06342d8d790992f7ae47b89403606253436e40409031',
  '600014550': '202306/a72dff758ca1c17cd0ecc8cedc11b893d208f409d5e6302faa0e9d298848abc3',
  '600084704': '202306/a8d0046a47433d952bf6ed17062deb8bd2184ba9aec0f7781df6bf9487a3ffcf',
  '600084758': '202306/bf0a820893cbaf20dd0333e27042e1ef9c8806e5b602b6a8c95af399db0bc77a',
  '600084782': '202306/2e44e2aa3e7a1cedf07fd0ae59fe69e86a60a2632660a006e3e9e7397b2d107e',
  '600084744': '202309/7c337e3dbe64402ec7e4678a619a4a6d95144e42f35161181ff78e143b7cf67a',
  '600084781': '202309/74d3ac436a7e374879578de1d87a941fbf566d39d5632b027c5097891ed32bd5',
  '600099658': '202306/4d549e53e6d0f632d5a633d1945280797b153e588f919221a07faa869812cc89',
  '600099655': '202306/a556bd7d93ce65e18f243a8892b5604f4faa994a4897315914216a710a706208',
  '600099620': '202306/5661bd04fecdb6e899f801147a22ab5d3a475bf2b62e30aec2c0023190ebc9b1',
  '600002309': '202306/f4f23633c578beea49a3841d88d3490100f029ee349059fa532869db889872c5',
  '600002521': '202306/380ad685c0c1d5b2c902246b8d2df6d3f9b45e2837abcfe493075bbded597a31',
  '600002483': '202306/9bd372ca292a82ce3aa08772b07efc4af1f85c21d1f268ea33440c49e9a0a488',
  '600002520': '202306/a66c836bd98ba3e41a2e9a570d4b9c50dedc6839e9de333e2e78212ad505f37e',
  '600002475': '202306/4120e89d3079d08aa17d382f69a2308ec70839b278367763c34a34666c75cb88',
  '600002508': '202306/7a6be5a2bb1dc53a945c016ff1f525dc4a84c51db371c15c89aa55404b0ba784',
  '600002485': '202306/28886880a4dc0f06fb7e0a528a1def0591d61a65870e29176ede0cc92033bbfd',
  '600002509': '202306/54b7e97cb816bb223fe05f3fc44da2c7820eb66e8550c19d23100f2c414ecc38',
  '600002498': '202306/d8273ae9be698ce2db21f5b886ecac95a73429593f93713c60ed8c12c38bf0d3',
  '600002506': '202306/6e060391fde0469801fc3d84dbf204b4f8d650d251f17d7595a6964c0bb99e81',
  '600002531': '202306/657651f411de2673d1770d9a78b44c1265704f7468cc41d4be7f51d630768494',
  '600002481': '202306/d59fec04c902e3581c617136d02d4b9b8c4cbe64272781ddd3525e80c823edb7',
  '600002516': '202306/3276a414ae0eaa0f116f2045cd913367967d0c7c1e978e8621ac3879436c6ed7',
  '600002525': '202306/74925962148a6d31c85808b6cd4e444c2a54bab393d2c5fc85e960b50e22fa86',
  '600002484': '202306/3208fe6564a293c21b711333fb3edb05bb5b406cff840573c9a8d839680a1579',
  '600002490': '202306/4eb45f4781d33d872af027dc01c941559aab55667dd99cc5c22bef7037807b13',
  '600002503': '202306/3c760d0d00463855890e8a1864ea4a6b6dd66b90c29b4ac714a4b17c16519871',
  '600002505': '202306/ac4ed6058a87c101ae7147ebc38905d0cae047fb73fd277ee5049b84f52bda36',
  '600002532': '202306/f35fa04b51b1ee4984b03578b65403570868ebca03c6c01e11b097f999a58d9b',
  '600002493': '202306/d545becdc81c60197b08c7f47380705e4665ed3fe55efc8b855e486f6e655378',
  '600002513': '202306/22d403f07a7cf5410b3ad3ddb65a11aa229a32475fac213f5344c9f0ec330ca1',
  '600152137': '202411/2642bf96eaf49fdc6b08db2cf6a3d8a7c30824bbcc199985e70e8b8846c5d14d',
  '600190405': '202411/cfe6b0f01c7e381471b774f5a9f615e1bb70b946ad658da9ed6fcae28d752881',
  '600190400': '202411/b63ce6fd91a92076273ea2d4679bfbe367ece51a114b54b79a66bc8de5831fa0',
  '600190737': '202411/8392c1ee75dca2a13f6dc0efa37519be4284764fecd65415a1a9f55b11534c5b',
  '600190401': '202411/fe60396ae9ead3125d763146d8bc1e9b51ed8e19e8dc61600e28cc0b2f2d28c7',
  '600190402': '202411/907600c544719ffdaa6b6fa177d91b530dc9ce38e3dfd43a14ea7c805a7df97d',
  '600190407': '202411/d9fe4441f6adcfe9fd7ee2e45bf46d2a355b0fa48ff10dbba12978d2f8cf9780',
  '600190406': '202411/182e779878c85642049514a6e033f6be41aa8bf5f489fadc6f63dfc50863c36d',
  '600190403': '202411/37f9668cded5cc19848cfe7dcaf717de4acc47667dde656ba2646aba372eebbe',
  '600171827': '202412/2b9301a4795c7f23b7ec7ed651d8c7df002ce8c608168970485999b03d29f783',
  '600152138': '202412/005fd504f809ab28ec8cdd5d34d3886f0611ddefa20ebcc0f3f7dc176ad528c7',
  '600213139': '202306/17d1e6db9a05a644517e8d2b30ee5c1e21e8bd15cb8a4bc0aa8ebba25289a16',
};

/**
 * 频道注册表：cnlid/livepid 取自央视频 App 接口（akiralereal/iptv 逆向，实测有效）。
 * status 为 2026-10-29 实测结论；geo 频道仍注册（可播地区的部署会自动可用）。
 */
const RAW_CHANNELS: RawChannelDef[] = [
  { id: 'cctv1', name: 'CCTV-1 综合', channelId: '2024078201', livePid: '600001859' },
  { id: 'cctv2', name: 'CCTV-2 财经', channelId: '2024075401', livePid: '600001800' },
  { id: 'cctv3', name: 'CCTV-3 综艺', channelId: '2024068501', livePid: '600001801', status: 'geo' },
  { id: 'cctv4', name: 'CCTV-4 中文国际', channelId: '2029797101', livePid: '600001814' },
  { id: 'cctv5', name: 'CCTV-5 体育', channelId: '2024078401', livePid: '600001818', status: 'geo' },
  { id: 'cctv5p', name: 'CCTV-5+ 体育赛事', channelId: '2024078001', livePid: '600001817', status: 'geo' },
  { id: 'cctv6', name: 'CCTV-6 电影', channelId: '2013693901', livePid: '600108442' },
  { id: 'cctv7', name: 'CCTV-7 国防军事', channelId: '2024072001', livePid: '600004092' },
  { id: 'cctv8', name: 'CCTV-8 电视剧', channelId: '2029793001', livePid: '600001803' },
  { id: 'cctv9', name: 'CCTV-9 纪录', channelId: '2024078601', livePid: '600004078' },
  { id: 'cctv10', name: 'CCTV-10 科教', channelId: '2024078701', livePid: '600001805' },
  { id: 'cctv11', name: 'CCTV-11 戏曲', channelId: '2027248701', livePid: '600001806' },
  { id: 'cctv12', name: 'CCTV-12 社会与法', channelId: '2027248801', livePid: '600001807' },
  { id: 'cctv13', name: 'CCTV-13 新闻', channelId: '2029797201', livePid: '600001811' },
  { id: 'cctv14', name: 'CCTV-14 少儿', channelId: '2027248901', livePid: '600001809' },
  { id: 'cctv15', name: 'CCTV-15 音乐', channelId: '2027249001', livePid: '600001815' },
  { id: 'cctv16', name: 'CCTV-16 奥林匹克', channelId: '2027249101', livePid: '600098637', status: 'geo' },
  { id: 'cctv164k', name: 'CCTV-16 4K', channelId: '2027249301', livePid: '600099502', status: 'geo' },
  { id: 'cctv17', name: 'CCTV-17 农业农村', channelId: '2027249401', livePid: '600001810' },
  { id: 'cctv4k', name: 'CCTV-4K 超高清', channelId: '2029810301', livePid: '600002264', extraDefns: ['uhd'] },
  { id: 'cctv8k', name: 'CCTV-8K 超高清', channelId: '2026774101', livePid: '600156816' },
  { id: 'cgtn', name: 'CGTN', channelId: '2024181701', livePid: '600014550' },
  { id: 'cgtnfy', name: 'CGTN 法语', channelId: '2024181801', livePid: '600084704' },
  { id: 'cgtney', name: 'CGTN 俄语', channelId: '2024181901', livePid: '600084758' },
  { id: 'cgtnalby', name: 'CGTN 阿拉伯语', channelId: '2024182001', livePid: '600084782' },
  { id: 'cgtnxby', name: 'CGTN 西班牙语', channelId: '2024182101', livePid: '600084744' },
  { id: 'cgtnwyjl', name: 'CGTN 纪录', channelId: '2024182301', livePid: '600084781' },
  { id: 'cctvfyjc', name: 'CCTV 风云剧场', channelId: '2025637103', livePid: '600099658', defn: 'shd' },
  { id: 'cctvdyjc', name: 'CCTV 第一剧场', channelId: '2026874203', livePid: '600099655', defn: 'shd' },
  { id: 'cctvhjjc', name: 'CCTV 怀旧剧场', channelId: '2026874303', livePid: '600099620', defn: 'shd' },
  { id: 'bjws', name: '北京卫视', channelId: '2024052703', livePid: '600002309' },
  { id: 'jsws', name: '江苏卫视', channelId: '2024171103', livePid: '600002521' },
  { id: 'dfws', name: '东方卫视', channelId: '2024054503', livePid: '600002483' },
  { id: 'zjws', name: '浙江卫视', channelId: '2024054703', livePid: '600002520' },
  { id: 'hnws', name: '湖南卫视', channelId: '2024054803', livePid: '600002475' },
  { id: 'hbws', name: '湖北卫视', channelId: '2024171203', livePid: '600002508' },
  { id: 'gdws', name: '广东卫视', channelId: '2024060903', livePid: '600002485' },
  { id: 'gxws', name: '广西卫视', channelId: '2024060703', livePid: '600002509' },
  { id: 'hljws', name: '黑龙江卫视', channelId: '2029797003', livePid: '600002498' },
  { id: 'hnws2', name: '海南卫视', channelId: '2024055603', livePid: '600002506' },
  { id: 'cqws', name: '重庆卫视', channelId: '2024061103', livePid: '600002531' },
  { id: 'szws', name: '深圳卫视', channelId: '2024061303', livePid: '600002481' },
  { id: 'scws', name: '四川卫视', channelId: '2024061403', livePid: '600002516' },
  { id: 'henanws', name: '河南卫视', channelId: '2029797303', livePid: '600002525' },
  { id: 'fjdnhz', name: '东南卫视', channelId: '2024061503', livePid: '600002484' },
  { id: 'gzhws', name: '贵州卫视', channelId: '2024061603', livePid: '600002490' },
  { id: 'jxws', name: '江西卫视', channelId: '2024061703', livePid: '600002503' },
  { id: 'lnws', name: '辽宁卫视', channelId: '2024171303', livePid: '600002505' },
  { id: 'ahws', name: '安徽卫视', channelId: '2024171403', livePid: '600002532' },
  { id: 'hbws2', name: '河北卫视', channelId: '2024171503', livePid: '600002493' },
  { id: 'sdws', name: '山东卫视', channelId: '2029787903', livePid: '600002513' },
  { id: 'tjws', name: '天津卫视', channelId: '2019927003', livePid: '600152137' },
  { id: 'jlws', name: '吉林卫视', channelId: '2025561503', livePid: '600190405' },
  { id: 'shanxiws', name: '陕西卫视', channelId: '2029795103', livePid: '600190400' },
  { id: 'nxws', name: '宁夏卫视', channelId: '2025608503', livePid: '600190737' },
  { id: 'nmgws', name: '内蒙古卫视', channelId: '2025561203', livePid: '600190401' },
  { id: 'ynws', name: '云南卫视', channelId: '2025561303', livePid: '600190402' },
  { id: 'shanxiws2', name: '山西卫视', channelId: '2025560803', livePid: '600190407' },
  { id: 'qhws', name: '青海卫视', channelId: '2025559103', livePid: '600190406' },
  { id: 'xzws', name: '西藏卫视', channelId: '2025558003', livePid: '600190403' },
  { id: 'cetv1', name: 'CETV-1', channelId: '2022823801', livePid: '600171827' },
  { id: 'gxpd', name: '国学频道', channelId: '2029360403', livePid: '600213139' },
  { id: 'xjws', name: '新疆卫视', channelId: '2019927403', livePid: '600152138' },
];

/** 注册表（导出供分类模块与测试使用） */
export const CCTV_CHANNELS: CctvChannelDef[] = RAW_CHANNELS.map((c) => ({
  id: c.id,
  name: c.name,
  channelId: c.channelId,
  livePid: c.livePid,
  defn: c.defn ?? 'fhd',
  status: c.status ?? 'ok',
  extraDefns: c.extraDefns ?? [],
  logo: LOGOS[c.livePid] ? `${LOGO_BASE}${LOGOS[c.livePid]}` : undefined,
}));

// —— 上游取票 ——

const API_URL = 'https://bkliveinfo.ysp.cctv.cn/';
/** 官方接口要求的 UA（其他 UA 会被拒绝） */
export const YSP_UA = 'qqlive';
/** 票据 + 地址缓存时长：实测 vkey≈4h，5 分钟内复用足够、又不会长期持旧票 */
const PLAYLISTS_TTL_MS = 5 * 60 * 1000;
/** 单次取票超时 */
const TICKET_TIMEOUT_MS = 8000;

interface TicketPayload {
  iretcode: number;
  errinfo?: string;
  playurl?: string;
  backurl_list?: string[];
}

/**
 * 向央视频接口取某频道某档位的播放地址（主 + 备）。
 * iretcode=0 成功；5=版权地区限制；25=无登录信息（需登录频道）。
 */
export async function requestPlayUrls(
  channel: { channelId: string; livePid: string; defn: CctvDefn },
  defn: CctvDefn,
  timeoutMs = TICKET_TIMEOUT_MS
): Promise<{ urls: string[]; payload: TicketPayload }> {
  const ticket = createCKey(channel.channelId);
  const query = new URLSearchParams({
    atime: '120',
    livepid: channel.livePid,
    cnlid: channel.channelId,
    appVer: APP_VERSION,
    app_version: '300090',
    caplv: '1',
    cmd: '2',
    defn,
    device: 'iPhone',
    encryptVer: '4.2',
    getpreviewinfo: '0',
    hevclv: '0',
    lang: 'zh-Hans_CN',
    livequeue: '0',
    logintype: '1',
    nettype: '1',
    newnettype: '1',
    newplatform: String(PLATFORM),
    platform: String(PLATFORM),
    sdtfrom: 'v3021',
    spacode: '23',
    spaudio: '1',
    spdemuxer: '6',
    spdrm: '2',
    spdynamicrange: '1',
    spflv: '1',
    spflvaudio: '1',
    sphdrfps: '60',
    sphttps: '1',
    spvcode: Buffer.from('H(30:1080,60:1080|30:1080,60:1080)').toString('base64'),
    spvideo: '4',
    stream: '1',
    system: '1',
    sysver: 'ios18.2.1',
    uhd_flag: defn === 'uhd' ? '1' : '0',
    cKey: ticket.cKey,
    guid: ticket.guid,
    fntick: String(ticket.timestamp),
    flowid: ticket.flowId,
    playbacktime: '0',
  });
  const res = await fetchUpstream(`${API_URL}?${query}`, {
    timeoutMs,
    retries: 1,
    headers: { 'User-Agent': YSP_UA, Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`官方接口 HTTP ${res.status}`);
  const payload = (await res.json()) as TicketPayload;
  if (Number(payload.iretcode) !== 0) {
    throw new Error(payload.errinfo || `官方接口返回 ${payload.iretcode}`);
  }
  const urls = [...new Set([payload.playurl, ...(payload.backurl_list ?? [])].map((u) => String(u || '').trim()).filter(Boolean))];
  if (!urls.length) throw new Error('官方接口没有返回可用的 HLS 地址');
  return { urls, payload };
}

// —— 标准化输出 ——

/** 每频道多清晰度的播放地址组 */
export interface CctvQualityUrls {
  defn: CctvDefn;
  label: CctvQualityLabel;
  url: string;
  backupUrls: string[];
}

/** 标准化的官方频道（/api/live/cctv 返回结构） */
export interface CctvLiveChannel {
  id: string;
  /** cleanName */
  name: string;
  logo?: string;
  /** 接口接受的默认档位 */
  defn: CctvDefn;
  /** ok=匿名可播；geo=版权地区限制；auth=需登录 */
  status: 'ok' | 'geo' | 'auth';
  /** 按清晰度从高到低的线路组（status=ok 时返回） */
  qualities: CctvQualityUrls[];
}

/** /api/live/cctv 响应 */
export interface CctvLiveResponse {
  updatedAt: number;
  channels: CctvLiveChannel[];
}

function qualitySort(a: CctvDefn, b: CctvDefn): number {
  const order: CctvDefn[] = ['uhd', 'fhd', 'shd', 'hd', 'sd'];
  return order.indexOf(a) - order.indexOf(b);
}

const CACHE_KEY = 'live:cctv:playlists';

/**
 * 拉取全部注册频道的多清晰度播放地址（服务端缓存 5 分钟）。
 * geo/auth 状态的频道保留条目并标注 status，qualities 为空数组——前端可显示
 * 「版权限制/需登录」徽标，而不是静默消失。
 */
export async function getCctvLive(force = false): Promise<CctvLiveResponse> {
  if (!force) {
    const cached = getCache<CctvLiveResponse>(CACHE_KEY);
    if (cached) return cached;
  }
  const channels: CctvLiveChannel[] = [];
  // 逐频道串行：官方接口按出口 IP 限流，并发取票易触发风控；63 个频道实测串行 8s 超时内完成
  for (const def0 of CCTV_CHANNELS) {
    const entry: CctvLiveChannel = {
      id: def0.id,
      name: def0.name,
      logo: def0.logo,
      defn: def0.defn,
      status: def0.status,
      qualities: [],
    };
    if (def0.status === 'ok') {
      const defns = [def0.defn, ...def0.extraDefns].sort(qualitySort);
      const qualities: CctvQualityUrls[] = [];
      for (const defn of defns) {
        try {
          const { urls } = await requestPlayUrls(def0, defn);
          qualities.push({ defn, label: DEFN_LABEL[defn], url: urls[0], backupUrls: urls.slice(1) });
        } catch {
          // 单档位失败不拖垮频道：保留其他档位；全部失败则 qualities 为空
        }
      }
      entry.qualities = qualities;
    }
    channels.push(entry);
  }
  const result: CctvLiveResponse = { updatedAt: Date.now(), channels };
  setCache(CACHE_KEY, result, PLAYLISTS_TTL_MS);
  return result;
}

/** 为单个频道取当前可播地址（回退用：官方源失败时回退 IPTV 同名频道） */
export async function getCctvChannelUrl(id: string, defn?: CctvDefn): Promise<string | undefined> {
  const def0 = CCTV_CHANNELS.find((c) => c.id === id);
  if (!def0 || def0.status !== 'ok') return undefined;
  try {
    const { urls } = await requestPlayUrls(def0, defn ?? def0.defn);
    return urls[0];
  } catch {
    return undefined;
  }
}
