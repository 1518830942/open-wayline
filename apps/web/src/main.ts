import './cesium/initCesiumBaseUrl';
import { createApp } from 'vue';
import 'cesium/Build/Cesium/Widgets/widgets.css';
import './styles/theme.css';
import App from './App.vue';

createApp(App).mount('#app');
