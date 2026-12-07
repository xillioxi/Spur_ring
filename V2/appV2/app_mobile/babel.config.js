module.exports = api => {
  const android = api.caller(caller => caller?.platform === 'android');
  return {
    presets: ['module:@react-native/babel-preset'],
    plugins: [
      ...(android ? [require.resolve('./localization/android-copy')] : []),
      'react-native-reanimated/plugin',
    ],
  };
};
