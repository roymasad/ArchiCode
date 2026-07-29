(ns memory-service.core
  (:require [memory-service.memory :as memory]))

(defn -main [& _]
  (memory/remember-preference :theme "dark"))
