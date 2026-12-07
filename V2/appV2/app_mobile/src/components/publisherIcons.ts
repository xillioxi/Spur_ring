import type { ImageSourcePropType } from 'react-native';

// Android publisher artwork from the corresponding Tencent MyApp listings.
const publisherIcons = new Map<string, ImageSourcePropType>([
  // https://sj.qq.com/appdetail/com.tencent.mm
  ['wechat', require('../assets/app-icons/wechat.png')],
  // https://sj.qq.com/appdetail/com.autonavi.minimap
  ['amap', require('../assets/app-icons/amap.png')],
  // https://sj.qq.com/appdetail/com.baidu.BaiduMap
  ['baidu-maps', require('../assets/app-icons/baidu-maps.png')],
  // https://sj.qq.com/appdetail/com.ss.android.lark
  ['feishu', require('../assets/app-icons/feishu.png')],
]);

export function getPublisherIcon(id: string): ImageSourcePropType | undefined {
  return publisherIcons.get(id);
}
