// Send the credential only over HTTPS, or to a loopback host for local dev.
function isSafeEndpoint(value) {
  let url
  try {
    url = new URL(value)
  } catch {
    return false
  }
  if (url.protocol === 'https:') return true
  return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
}

// Read the credential from the form for every request, including automatic retries,
// and only attach it when that request goes to a safe target (the upload URL
// returned by the server can differ from the endpoint).
function addAuthorization(req) {
  if (isSafeEndpoint(req.getURL())) {
    req.setHeader('Authorization', document.querySelector('#auth-token').value)
  }
}

// Fetch a protected file with the credential it was uploaded with and return a
// blob URL, or null. Binding the token at upload time keeps an old entry from
// sending a newer token (maybe for another Worker) to its original host.
async function fetchWithToken(url, token) {
  if (!isSafeEndpoint(url)) {
    window.alert('Refusing to send the auth token to a non https, non localhost URL.')
    return null
  }
  const response = await fetch(url, { headers: { Authorization: token } })
  if (!response.ok) {
    window.alert(`Download failed: ${response.status}`)
    return null
  }
  return URL.createObjectURL(await response.blob())
}

let stopRecording = null
let upload = null
const recordBtn = document.querySelector('#record-btn')
const alertBox = document.querySelector('#support-alert')
const progressBox = document.querySelector('#progress-note')
const uploadList = document.querySelector('#upload-list')
const chunkInput = document.querySelector('#chunksize')
const endpointInput = document.querySelector('#endpoint')

if (!tus.isSupported) {
  alertBox.classList.remove('hidden')
}

if (!recordBtn) {
  throw new Error('Record button not found on this page. Aborting upload-demo.')
}

recordBtn.addEventListener('click', (e) => {
  e.preventDefault()
  if (stopRecording) {
    recordBtn.textContent = 'Start Recording'
    stopRecording()
  } else {
    recordBtn.textContent = 'Stop Recording'
    startStreamUpload()
  }
})

function startUpload(file, endpoint) {
  if (!isSafeEndpoint(endpoint)) {
    window.alert('Use an https endpoint (or http on localhost) so the auth token is not sent in clear text.')
    return
  }
  let chunkSize = Number.parseInt(chunkInput.value, 10)
  if (Number.isNaN(chunkSize)) {
    chunkSize = Number.POSITIVE_INFINITY
  }

  const options = {
    resume: false,
    endpoint,
    onBeforeRequest: addAuthorization,
    chunkSize,
    retryDelays: [0, 1000, 3000, 5000],
    uploadLengthDeferred: true,
    metadata: {
      filename: 'webcam.webm',
      filetype: 'video/webm',
    },
    onError(error) {
      if (error.originalRequest) {
        if (window.confirm(`Failed because: ${error}\nDo you want to retry?`)) {
          upload.start()
          return
        }
      } else {
        window.alert(`Failed because: ${error}`)
      }

      reset()
    },
    onProgress(bytesUploaded) {
      progressBox.textContent = `Uploaded ${bytesUploaded} bytes so far.`
    },
    onSuccess() {
      const listItem = document.createElement('li')

      const video = document.createElement('video')
      video.controls = true
      listItem.appendChild(video)

      const lineBreak = document.createElement('br')
      listItem.appendChild(lineBreak)

      const anchor = document.createElement('a')
      anchor.textContent = `Download ${options.metadata.filename}`
      anchor.download = options.metadata.filename
      anchor.className = 'btn btn-success'
      listItem.appendChild(anchor)

      // Playback and download need the Authorization header, so load the file once with it.
      fetchWithToken(upload.url, document.querySelector('#auth-token').value).then((blobUrl) => {
        if (!blobUrl) return
        video.src = blobUrl
        anchor.href = blobUrl
      })

      uploadList.appendChild(listItem)
      reset()
    },
  }

  upload = new tus.Upload(file, options)
  upload.start()
}

function startStreamUpload() {
  // Check the endpoint before the camera starts, so a rejected setup never leaves it recording.
  // The checked value is captured here so an edit while the camera prompt is open cannot change it.
  const endpoint = endpointInput.value
  if (!isSafeEndpoint(endpoint)) {
    window.alert('Use an https endpoint (or http on localhost) so the auth token is not sent in clear text.')
    recordBtn.textContent = 'Start Recording'
    return
  }
  navigator.mediaDevices
    .getUserMedia({ video: true })
    .then((stream) => {
      const mr = new MediaRecorder(stream)
      const chunks = []
      let done = false
      let onDataAvailable = null

      mr.onerror = onError
      mr.onstop = () => {
        done = true
        if (onDataAvailable) onDataAvailable(readableRecorder.read())
      }
      mr.ondataavailable = (event) => {
        chunks.push(event.data)
        if (onDataAvailable) {
          onDataAvailable(readableRecorder.read())
          onDataAvailable = undefined
        }
      }

      mr.start(1000)

      const readableRecorder = {
        read() {
          if (done && chunks.length === 0) {
            return Promise.resolve({ done: true })
          }

          if (chunks.length > 0) {
            return Promise.resolve({ value: chunks.shift(), done: false })
          }

          return new Promise((resolve) => {
            onDataAvailable = resolve
          })
        },
      }

      startUpload(readableRecorder, endpoint)

      stopRecording = () => {
        for (const t of stream.getTracks()) {
          t.stop()
        }
        mr.stop()
        stopRecording = null
      }
    })
    .catch(onError)
}

function reset() {
  upload = null
}

function onError(error) {
  console.log(error)
  alert(`An error occurred: ${error}`)

  upload = null
  stopRecording = null
  recordBtn.textContent = 'Start Recording'
}
