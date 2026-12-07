import React,{useState} from 'react';
import {AppRegistry,Text,View,Button} from 'react-native';
import {name} from './app.json';
import {phoneAgentTools} from './src/services/agentPhoneTools';
function Test(){
  const [status,show]=useState('Ready');
  async function run(){
    const signal=new AbortController().signal;
    const tools=phoneAgentTools(undefined,e=>global.nativeLoggingHook('SpurVisionQA '+e.title+' '+(e.detail||''),2));
    const call=(name,args)=>tools.find(t=>t.name===name).run(args,signal);
    try{
      const apps=await call('phone_find_apps',{query:'com.autonavi.minimap'});
      await call('phone_open_app',{id:apps.apps[0].id});
      const result=await call('phone_visual_tap',{target:'Tap the Amap homepage place search box labeled 查找地点、公交、地铁, to search for 太湖.'});
      show(JSON.stringify(result));global.nativeLoggingHook('SpurVisionQA result '+JSON.stringify(result),2);
    }catch(e){show(String(e));global.nativeLoggingHook('SpurVisionQA error '+String(e).slice(0,300),2);}
  }
  return <View style={{paddingTop:60}}><Button title="Test visual search" onPress={run}/><Text>{status}</Text></View>;
}
AppRegistry.registerComponent(name,()=>Test);
