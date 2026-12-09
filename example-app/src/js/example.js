// @ts-check
import { LlamaContext, Llama } from '@cantoo/capacitor-llama';
import { Filesystem, Directory } from '@capacitor/filesystem';
import { Capacitor } from '@capacitor/core';

const platform = Capacitor.getPlatform(); 
const directory = Directory.Data

const models = {
  'qwen2.5-0.5b': {
    path: 'Qwen2.5-0.5B-Instruct-Q5_K_S.gguf',
    url: 'https://huggingface.co/medmekk/Qwen2.5-0.5B-Instruct.GGUF/resolve/main/Qwen2.5-0.5B-Instruct-Q5_K_S.gguf'
  },
  'qwen3.5-0.8b': {
    path: 'Qwen3.5-0.8B-Q5_K_M.gguf',
    url: 'https://huggingface.co/unsloth/Qwen3.5-0.8B-GGUF/resolve/main/Qwen3.5-0.8B-Q5_K_M.gguf'
  },
  'gpt-pt':{
    path: "fine-tuned-gpt2-portuguese-q8_0.gguf",
    url: "https://huggingface.co/Matheusrdsantos/fine-tuned-gpt2-portuguese-GGUF/resolve/main/fine-tuned-gpt2-portuguese-q8_0.gguf",
  }
}

/** @type { keyof models } */
const modelName = 'gpt-pt'

function showBtn(id) {
  const btn = document.getElementById(id)
  if (!(btn instanceof HTMLButtonElement)) {
    console.error(id, 'btn not found')
    return
  }
  btn.disabled = false
  btn.style.display = 'block'
}

function hideBtn(id) {
  const btn = document.getElementById(id)
  if (!(btn instanceof HTMLButtonElement)) {
    console.error(id, 'btn not found')
    return
  }
  btn.disabled = true
  btn.style.display = 'none'
}

// @ts-ignore
window.downloadModel = async () => {
  console.log('downloading model from url:', models[modelName].url)
  await Filesystem.downloadFile({
    url: models[modelName].url,
    directory,
    path: models[modelName].path,
  }).then(result => {
    console.log('download model', result.path)
    hideBtn('downloadModel')
  }).catch(e => console.error('error during download', e))
}

/** @type {LlamaContext} */
let context
// @ts-ignore
window.loadModel = async () => {
  const releaseBtn = document.getElementById('loadModel')
  if (!(releaseBtn instanceof HTMLButtonElement)) {
    console.error('release btn not found')
    return
  }
  /** @type {string | undefined} */
  let modelPath
  if (platform === 'web') {
    // On web, the plugin downloads the model from the url and keeps it in wllama's browser cache.
    // The Filesystem web implementation only returns a virtual path (e.g. /DATA/...) that cannot be fetched.
    modelPath = models[modelName].url
  } else {
    const result = await Filesystem.getUri({
      path: models[modelName].path,
      directory,
    })
    modelPath = result.uri.split('file://').pop()
    if (!modelPath) {
      console.error('Invalid model uri: ', result.uri)
      return
    }
  }
  console.log('model path: ', modelPath)
  try {
  context = await LlamaContext.from({
    // ios and android: absolute path; electron: absolute path (e.g. /path/to/model.gguf); web: url or Blob
    model: modelPath,
    // use_mlock: true,
    n_ctx: 512,
    n_gpu_layers: 0,
    
  })

  hideBtn('loadModel')
  showBtn('releaseModel')
  showBtn('sendMessage')
  console.log('loaded model: ', context.model)
  console.log('result', context.id, context.model.desc, context.model.size, context.model.nVocab)
  } catch (err) {
    console.log('load failed', err)
  }
}

// @ts-ignore
window.getVocab = (p) => Llama.getVocab(p) 

const stopWords = [
  "</s>",
  "<|end|>",
  "user:",
  "assistant:",
  "<|im_end|>",
  "<|eot_id|>",
  "<|end▁of▁sentence|>",
  "<|end_of_text|>",
  "<｜end▁of▁sentence｜>",
];

let chat = [
  {
    role: "system",
    content:
      "This is a conversation between user and assistant, a friendly chatbot.",
  },
]

function updateMessagesLayout() {
  const messagesContainer = document.getElementById('messagesContainer')
  if (!messagesContainer) return
  messagesContainer.innerHTML = chat.map(message => {
    const { role, content } = message
    if (role === 'system') return ''
    return `<div class="message ${role === 'user' ? 'sent' : 'received'}">${content}</div>`
  }).join('\n')
}

function clearChat() {
  chat = []
  updateMessagesLayout()
}

function pushMessage(message) {
  chat.push(message)
  updateMessagesLayout()
}

function updateLastMessage(token) {
  const last = chat[chat.length - 1]
  if (!last) return
  last.content += token
  updateMessagesLayout()
}

// @ts-ignore
window.completion = async () => {
  const messageInput = document.getElementById('messageInput')
  if (!(messageInput instanceof HTMLInputElement)) return
  pushMessage({
    role: 'user',
    content: messageInput.value
  })
  messageInput.value = ''
  pushMessage({
    role: 'assistant',
    content: ''
  })
  const { content } = await context.completion({
    messages: chat,
    stop: stopWords,
    n_predict: 300,
    onToken: (event) => {
      console.log('onToken', event)
      updateLastMessage(event.tokenResult.token)
    }
  })
  // pushMessage({
  //   role: 'assistant',
  //   content
  // })
}

// @ts-ignore
window.releaseModel = async () => {
  await context.release()
  clearChat()
  showBtn('loadModel')
  hideBtn('releaseModel')
  hideBtn('sendMessage')
}

;(async () => {
  console.log('platform: ', platform)
  if (platform === 'android' || platform === 'ios') {
    // await Filesystem.deleteFile({
    //   path: models[modelName].path,
    //   directory,
    // }).then(() => console.log('model file deleted successfully'))
    //   .catch(() => console.log('error occurred while deleting the model file'))
    
    const hasModel = await Filesystem.stat({
      path: models[modelName].path,
      directory,
    }).catch(() => { 
      console.log('the model is missing')
      return false
    })

    if (hasModel) {
      hideBtn('downloadModel')
      console.log('the model is ready')
      // @ts-ignore
      await window.loadModel()
      // @ts-ignore
      const tokens = await context.getVocab()
      console.log('tokens', tokens)
      // @ts-ignore
      window.tokens = tokens
      let bias = []
      let i = 0
      for (const token of tokens.vocab) {
        const rawText = token
        const tkNumber = i++
        // allow only token 128
        if (rawText.startsWith(' novo')) {
          continue
        }
        bias.push([tkNumber, false])
      }
      // @ts-ignore
      await context.completion({
        prompt: "teste",
        n_predict: 1,
        // n_probs: 3,
        // @ts-ignore
        logit_bias: bias
      }).then(result => {
        console.log('result', result)
      })

      await new Promise(resolve => setTimeout(resolve, 2000))

      bias = []
      i = 0
      for (const token of tokens.vocab) {
        const rawText = token
        const tkNumber = i++
        // allow only token 256
        if (rawText.startsWith(' casa')) {
          continue
        }
        bias.push([tkNumber, false])
      }

      // @ts-ignore
      await context.completion({
        prompt: "nova",
        n_predict: 1,
        // n_probs: 3,
        // @ts-ignore
        logit_bias: bias
      }).then(result => {
        console.log('result 2', result)
      })
    } else {
      showBtn('downloadModel')
    }
  
  } else if (platform === 'electron' || platform === 'web') {
    // electron loads from an absolute path; web downloads the model itself when loading it
    hideBtn('downloadModel')
  }
})()

hideBtn('releaseModel')
hideBtn('sendMessage')
// hideBtn('downloadModel')