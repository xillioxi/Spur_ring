import React, {useRef, useState} from 'react';
import {AppRegistry, Button, Text, View} from 'react-native';
import {name} from './app.json';
import {RingAssistantTurn} from './src/services/ringAssistant';
import {ringPhoneControlEnabled, setRingPhoneControlEnabled} from './src/services/ringPhoneControlSettings';
import {listVoiceCommandSessions, getVoiceCommandSession} from './src/services/voiceCommandSessions';

function TranscriptTest() {
  const busy = useRef(false);
  const [result, setResult] = useState('');
  async function run(text) {
    if (busy.current) return;
    busy.current = true;
    setResult(text);
    try {
      if (!await ringPhoneControlEnabled()) await setRingPhoneControlEnabled(true);
      const turn = new RingAssistantTurn(Date.now());
      const reply = await turn.run(text, new AbortController().signal);
      setResult(reply || '未执行');
    } catch (e) {
      setResult(String(e));
    } finally {
      busy.current = false;
    }
  }
  async function trace() {
    const [last] = await listVoiceCommandSessions();
    if (!last) return;
    const session = await getVoiceCommandSession(last.id);
    setResult([session.transcript,session.status,session.result,...session.events.slice(-9).map(e=>[e.title,e.detail].filter(Boolean).join(' · '))].join('\n'));
  }
  return <View style={{flex:1,padding:24,paddingTop:64,gap:14,backgroundColor:'white'}}>
    <Text style={{fontSize:22,color:'black'}}>Spur · 转写命令测试</Text>
    {['打开高德地图','导航到苏州湖'].map(text=><Button key={text} title={text} onPress={()=>run(text)} />)}
    <Button title="查看执行记录" onPress={trace} />
    <Text style={{color:'black'}}>{result}</Text>
  </View>;
}
AppRegistry.registerComponent(name, () => TranscriptTest);
