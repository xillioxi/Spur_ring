import AsyncStorage from '@react-native-async-storage/async-storage';
import {saveSiliconFlowModel} from './src/services/siliconFlowSettings';
import {AppRegistry, Button, Text, View} from 'react-native';
import React, {useRef, useState} from 'react';
import {name} from './app.json';
import {RingAssistantTurn} from './src/services/ringAssistant';
import {ringPhoneControlEnabled,setRingPhoneControlEnabled} from './src/services/ringPhoneControlSettings';
import {listVoiceCommandSessions,getVoiceCommandSession} from './src/services/voiceCommandSessions';

function FlashTest() {
  const [status,setStatus]=useState('准备就绪');
  const busy=useRef(false);
  async function run(){
    if(busy.current)return;
    busy.current=true;
    const keys=['spur-siliconflow-cn-chat-model-v1','spur-siliconflow-phone-routing-v1'];
    let before;
    try {
      before=await AsyncStorage.multiGet(keys);
      await saveSiliconFlowModel('deepseek-ai/DeepSeek-V4-Flash');
      if(!await ringPhoneControlEnabled())await setRingPhoneControlEnabled(true);
      const text='导航到苏州湖';
      setStatus(text);
      const turn=new RingAssistantTurn(Date.now());
      const response=await turn.run(text,new AbortController().signal);
      setStatus(response||'未执行');
    } catch(e) {
      setStatus(String(e));
    } finally {
      if(before)for(const [k,v] of before) {
        if(v===null)await AsyncStorage.removeItem(k);
        else await AsyncStorage.setItem(k,v);
      }
      busy.current=false;
      const [last]=await listVoiceCommandSessions();
      if(last){
        const session=await getVoiceCommandSession(last.id);
        global.nativeLoggingHook?.('SpurFlashQA finished '+session.model+' '+session.status,2);
      }
    }
  }
  return <View style={{flex:1,padding:24,paddingTop:64,gap:14,backgroundColor:'white'}}>
    <Text style={{fontSize:22,color:'black'}}>Spur · V4 Flash</Text>
    <Button title="导航到苏州湖" onPress={run}/>
    <Text style={{color:'black'}}>{status}</Text>
  </View>;
}
AppRegistry.registerComponent(name,()=>FlashTest);
