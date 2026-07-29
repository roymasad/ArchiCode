(ns memory-service.memory)

(def current-preferences (atom {}))

(defn remember-preference [key value]
  (swap! current-preferences assoc key value))

(defn recall-preference [key]
  (get @current-preferences key))
